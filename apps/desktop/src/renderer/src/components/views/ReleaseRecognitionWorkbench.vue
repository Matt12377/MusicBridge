<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type {
  LibraryGovernanceRecognitionCandidateItem,
  LibraryGovernanceRecognitionConfig,
  LibraryGovernanceReleaseRecognitionItem,
  LibraryGovernanceReleaseRecognitionJobStatus,
  LibraryGovernanceReleaseRecognitionState,
} from '@music-bridge/contracts'

const props = withDefaults(
  defineProps<{
    embedded?: boolean
    initialStateFilter?: 'all' | LibraryGovernanceReleaseRecognitionState
    navigationNonce?: number
  }>(),
  {
    embedded: false,
    initialStateFilter: undefined,
    navigationNonce: 0,
  },
)
const benchRootRef = ref<HTMLElement | null>(null)

const emit = defineEmits<{
  updated: []
}>()

const api = window.musicBridge?.libraryGovernance

const loading = ref(false)
const busyKey = ref('')
const configSaving = ref(false)
const notice = ref('')
const error = ref('')

const config = ref<LibraryGovernanceRecognitionConfig | null>(null)
const job = ref<LibraryGovernanceReleaseRecognitionJobStatus | null>(null)
const items = ref<readonly LibraryGovernanceReleaseRecognitionItem[]>([])
const total = ref(0)
const counts = ref<Record<LibraryGovernanceReleaseRecognitionState, number>>({
  exact_edition: 0,
  release_group: 0,
  local_curated: 0,
  conflict_pending: 0,
  unmatched: 0,
  independent_local: 0,
})

const stateFilter = ref<'all' | LibraryGovernanceReleaseRecognitionState>('all')
const queryText = ref('')
const offset = ref(0)
const pageLimit = 40

const settingsOpen = ref(false)
const discogsTokenInput = ref('')
const acoustIdKeyInput = ref('')

let pollTimer: number | null = null
let initialFilterApplied = false

const stateMeta: Record<LibraryGovernanceReleaseRecognitionState, { label: string; tone: string }> = {
  exact_edition: { label: '精确版次', tone: 'green' },
  release_group: { label: '发行组', tone: 'blue' },
  local_curated: { label: '华语补全', tone: 'teal' },
  conflict_pending: { label: '冲突待拍板', tone: 'amber' },
  independent_local: { label: '独立本地版', tone: 'muted' },
  unmatched: { label: '未收录', tone: 'muted' },
}

const sourceLabels: Record<LibraryGovernanceRecognitionCandidateItem['source'], string> = {
  musicbrainz: 'MusicBrainz',
  discogs: 'Discogs',
  acoustid: 'AcoustID',
  netease: '网易云音乐（弱补全）',
  itunes: 'Apple iTunes（弱补全）',
}

const conflictReasonLabels: Record<string, string> = {
  barcode_mismatch: '条码冲突',
  catno_mismatch: '目录编号冲突',
  catalog_number_mismatch: '目录编号冲突',
  mbid_mismatch: 'MusicBrainz ID 冲突',
  disc_id_mismatch: 'CD DiscID 冲突',
  track_count_mismatch: '曲目数不符',
  track_duration_mismatch: '曲目时长超出容差',
  multiple_release_groups: '命中多个不同发行组',
  multiple_distinct_release_groups: '命中多个不同发行组',
  close_runner_up: '多版次得分接近需人工拍板',
  low_confidence: '综合置信度不足',
  weak_source_ambiguous: '弱源存在多个候选',
  suppressed_by_user: '该候选已被用户抑制',
  missing_track_alignment: '部分音轨未能对齐',
  upstream_partial_failure: '部分外部源暂不可用或受限，已降级禁止自动判精确版次',
  cue_estimated_artist_mismatch: '估算 CUE DiscID 与本地艺人不符',
  no_pressing_proof: '缺少版次级硬证据（保留发行组）',
  folder_tag_disc_conflict: '目录分碟与标签碟号冲突（已按目录分碟防交错）',
  mismatched_disc_log: '抓轨日志曲数与目标碟不符（已忽略该日志）',
  disc_log_mismatch: '抓轨日志曲数与目标碟不符（已忽略该日志）',
  missing_master_duration: '缺母带时长（暂缓提交估算盘号）',
  cue_duplicate_source_offsets: 'CUE 含重复同源起点（可提取资料，不可自动定版或直接分轨）',
  cue_cross_sheet_same_source_conflict: '多份 CUE 引用同一音源但切分不一致（已阻止自动定版，请核对正确 CUE）',
  member_mapping_pending: '分组重排成员待核（已阻止自动写入，请核对目录曲目）',
}

const sourceHealthLabels: Record<string, { label: string; tone: string }> = {
  ok: { label: '连接正常', tone: 'is-green' },
  configured: { label: '已配置', tone: 'is-blue' },
  unconfigured: { label: '未配置', tone: 'is-muted' },
  auth_error: { label: '认证失败 (401)', tone: 'is-error-pill' },
  rate_limited: { label: '限流或暂缓重试', tone: 'is-amber-pill' },
  unavailable: { label: '暂不可用 (503)', tone: 'is-amber-pill' },
}

const queryStatusLabels: Record<string, string> = {
  ok: '查询正常',
  not_found: '外部源未收录',
  auth_error: '上次查询鉴权失败 (401)',
  rate_limited: '上次查询限流或暂缓重试',
  unavailable: '上次查询外部源暂不可用 (503)',
  partial_failed: '上次查询部分强源不可用',
}

type ConfirmableField = 'title' | 'artist' | 'album' | 'year' | 'editionLabel'

const weakOverwriteAllowed = ref<Record<string, boolean>>({})
const strongFieldPrefs = ref<Record<string, Record<ConfirmableField, boolean>>>({})
const pressingConflictAck = ref<Record<string, boolean>>({})
const borrowKeepOpen = ref<Record<string, boolean>>({})

const isRunning = computed(() => job.value?.state === 'running')
const progressPct = computed(() => {
  const j = job.value
  if (!j || j.totalReleases <= 0) return 0
  return Math.max(0, Math.min(100, Math.round((j.processedReleases / j.totalReleases) * 100)))
})

function candKey(item: LibraryGovernanceReleaseRecognitionItem, cand: LibraryGovernanceRecognitionCandidateItem): string {
  return `${item.releaseUnitKey}::${cand.source}:${cand.externalReleaseId}`
}

function getStrongFields(
  item: LibraryGovernanceReleaseRecognitionItem,
  cand: LibraryGovernanceRecognitionCandidateItem,
): Record<ConfirmableField, boolean> {
  const k = candKey(item, cand)
  if (!strongFieldPrefs.value[k]) {
    strongFieldPrefs.value[k] = {
      title: true,
      artist: true,
      album: true,
      year: !item.localYear || !cand.year || item.localYear === cand.year,
      editionLabel: !item.localEditionLabel && Boolean(cand.editionLabel),
    }
  }
  return strongFieldPrefs.value[k]!
}

function getSelectedStrongFields(
  item: LibraryGovernanceReleaseRecognitionItem,
  cand: LibraryGovernanceRecognitionCandidateItem,
): ConfirmableField[] {
  const prefs = getStrongFields(item, cand)
  return (['title', 'artist', 'album', 'year', 'editionLabel'] as const).filter((f) => {
    if (f === 'year' && !cand.year) return false
    if (f === 'editionLabel' && !cand.editionLabel) return false
    return prefs[f]
  })
}

function getCandidatePressingConflicts(
  item: LibraryGovernanceReleaseRecognitionItem,
  cand: LibraryGovernanceRecognitionCandidateItem,
): string[] {
  const own = (cand.softConflicts ?? []).filter((n) => n.startsWith('pressing_'))
  if (own.length > 0) return own
  return item.conflictReasons.filter((n) => n.startsWith('pressing_'))
}

function canConfirmStrongEdition(
  item: LibraryGovernanceReleaseRecognitionItem,
  cand: LibraryGovernanceRecognitionCandidateItem,
): boolean {
  if (item.state === 'independent_local') return false
  if (cand.hardConflicts.length > 0) return false
  if (getSelectedStrongFields(item, cand).length === 0) return false
  const pressing = getCandidatePressingConflicts(item, cand)
  if (pressing.length > 0 && !pressingConflictAck.value[candKey(item, cand)]) return false
  return true
}

function sourceHealthMeta(status?: string): { label: string; tone: string } {
  return sourceHealthLabels[status ?? 'unconfigured'] ?? { label: '未知', tone: 'is-muted' }
}

function isQueryDegradedUnmatched(item: LibraryGovernanceReleaseRecognitionItem): boolean {
  return (
    item.state === 'unmatched' &&
    Boolean(item.lastQueryStatus) &&
    item.lastQueryStatus !== 'ok' &&
    item.lastQueryStatus !== 'not_found'
  )
}

function translateReason(code: string): string {
  if (conflictReasonLabels[code]) return conflictReasonLabels[code]
  if (code.startsWith('track_count_mismatch:')) return `曲目数不符 (${code.slice('track_count_mismatch:'.length).replace('_vs_', ' vs ')})`
  if (code.startsWith('disc_count_mismatch:')) return `碟片数不符 (${code.slice('disc_count_mismatch:'.length).replace('_vs_', ' vs ')})`
  if (code.startsWith('pressing_country_conflict:')) return `发行地区冲突 (${code.slice('pressing_country_conflict:'.length).replace('_vs_', ' vs ')})`
  if (code.startsWith('pressing_reissue_conflict:')) return `首版/复刻版冲突 (${code.slice('pressing_reissue_conflict:'.length)})`
  if (code.startsWith('pressing_media_conflict:')) return `介质压盘冲突 (${code.slice('pressing_media_conflict:'.length).replace('_vs_', ' vs ')})`
  if (code.startsWith('insufficient_comparable_durations:')) return `可比曲目时长不足 (${code.slice('insufficient_comparable_durations:'.length)}，仅作参考)`
  if (/^track_[\d-]+_duration_diverged:/u.test(code)) return `单曲时长偏差过大 (${code.split(':')[1] ?? ''})`
  if (code.startsWith('duration_ratio_too_low:')) return `时长吻合比例不足 (${code.slice('duration_ratio_too_low:'.length)})`
  if (code.startsWith('classical_work_mismatch')) return '古典作品号冲突'
  return code
}

function formatMs(ms?: number | null): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '--:--'
  const sec = Math.round(ms / 1000)
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`
}

function formatDeltaMs(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms)) return '-'
  return `${(ms / 1000).toFixed(1)}s`
}

function stopPolling(): void {
  if (pollTimer !== null) {
    window.clearInterval(pollTimer)
    pollTimer = null
  }
}

function ensurePolling(): void {
  if (pollTimer !== null || !api) return
  pollTimer = window.setInterval(() => {
    void pollJobStatus()
  }, 1500)
}

async function pollJobStatus(): Promise<void> {
  if (!api) return
  try {
    const status = await api.getReleaseRecognitionStatus()
    const wasRunning = job.value?.state === 'running'
    job.value = status
    if (status.state !== 'running') {
      stopPolling()
      if (wasRunning) {
        await refreshAll()
        emit('updated')
      }
    }
  } catch {
    // 静默忽略单次轮询抖动
  }
}

async function refreshConfig(): Promise<void> {
  if (!api) return
  config.value = await api.getRecognitionConfig()
  counts.value = { ...config.value.stateCounts }
}

async function refreshList(resetOffset = false): Promise<void> {
  if (!api) return
  if (resetOffset) offset.value = 0
  loading.value = true
  error.value = ''
  try {
    const res = await api.listReleaseRecognitions({
      state: stateFilter.value,
      query: queryText.value.trim() || undefined,
      offset: offset.value,
      limit: pageLimit,
    })
    items.value = res.items
    total.value = res.total
    counts.value = { ...res.counts }
  } catch (err) {
    error.value = err instanceof Error ? err.message : '加载发行识别列表失败。'
  } finally {
    loading.value = false
  }
}

async function refreshAll(): Promise<void> {
  if (!api) return
  error.value = ''
  try {
    const [cfg, status] = await Promise.all([
      api.getRecognitionConfig(),
      api.getReleaseRecognitionStatus(),
    ])
    config.value = cfg
    counts.value = { ...cfg.stateCounts }
    job.value = status
    if (status.state === 'running') ensurePolling()
    if (!initialFilterApplied) {
      initialFilterApplied = true
      if (props.initialStateFilter) {
        stateFilter.value = props.initialStateFilter
      } else if (cfg.stateCounts.conflict_pending > 0) {
        stateFilter.value = 'conflict_pending'
      }
    }
    await refreshList(false)
  } catch (err) {
    error.value = err instanceof Error ? err.message : '无法获取发行识别服务状态。'
  }
}

async function startRecognition(onlyPending: boolean, cursor?: string, rootId?: string): Promise<void> {
  if (!api || isRunning.value) return
  error.value = ''
  notice.value = ''
  try {
    job.value = await api.startReleaseRecognition({
      onlyPending,
      ...(cursor ? { cursor } : {}),
      ...(rootId ? { rootId } : {}),
    })
    notice.value = cursor
      ? `已继续下一批${onlyPending ? '增量识别' : '全库核验'}任务（仅只读写入 Mousa 治理库）。`
      : onlyPending
        ? '已启动增量发行识别任务（仅只读写入 Mousa 治理库）。'
        : '已启动全库发行核验任务（跳过人工已确认与独立本地版，仅只读写入 Mousa 治理库）。'
    if (job.value.state === 'running') ensurePolling()
    else await refreshAll()
  } catch (err) {
    error.value = err instanceof Error ? err.message : '启动发行识别失败。'
  }
}

async function stopRecognition(): Promise<void> {
  if (!api) return
  try {
    job.value = await api.stopReleaseRecognition()
    stopPolling()
    notice.value = '已请求停止发行识别任务。'
    await refreshList(false)
  } catch (err) {
    error.value = err instanceof Error ? err.message : '停止任务失败。'
  }
}

async function saveConfig(clearDiscogs = false, clearAcoustId = false): Promise<void> {
  if (!api || configSaving.value) return
  configSaving.value = true
  error.value = ''
  notice.value = ''
  try {
    const payload: { discogsToken?: string | null; acoustIdClientKey?: string | null } = {}
    if (clearDiscogs) payload.discogsToken = null
    else if (discogsTokenInput.value.trim()) payload.discogsToken = discogsTokenInput.value.trim()
    if (clearAcoustId) payload.acoustIdClientKey = null
    else if (acoustIdKeyInput.value.trim()) payload.acoustIdClientKey = acoustIdKeyInput.value.trim()
    config.value = await api.setRecognitionConfig(payload)
    discogsTokenInput.value = ''
    acoustIdKeyInput.value = ''
    notice.value = config.value.storageBackend === 'safe_storage'
      ? '外部识别源凭据已通过 macOS Keychain / safeStorage 加密保存至独立保险库，不写入 SQLite 治理库。'
      : '外部识别源凭据已更新至本次运行内存，不写入 SQLite 治理库。'
  } catch (err) {
    error.value = err instanceof Error ? err.message : '保存识别源配置失败。'
  } finally {
    configSaving.value = false
  }
}

async function toggleRecognitionPolicy(
  key: 'autoBackfillEnabled' | 'autoNormalizeExactEnabled',
  value: boolean,
): Promise<void> {
  if (!api || configSaving.value) return
  configSaving.value = true
  error.value = ''
  try {
    config.value = await api.setRecognitionConfig({ [key]: value })
    notice.value =
      key === 'autoBackfillEnabled'
        ? (value ? '已开启 1A 空闲全自动存量巡航。' : '已关闭 1A 空闲自动续批，仅对新歌运行。')
        : (value ? '已开启 2B 高置信精确版次自动规范（仅写 Mousa 私有库，全量可撤回）。' : '已关闭 2B 覆盖规范，仅自动补齐空缺字段。')
  } catch (err) {
    error.value = err instanceof Error ? err.message : '更新识别策略失败。'
  } finally {
    configSaving.value = false
  }
}

function clearItemAckState(releaseUnitKey: string): void {
  const prefix = `${releaseUnitKey}::`
  for (const mapRef of [pressingConflictAck, weakOverwriteAllowed, borrowKeepOpen]) {
    const next: Record<string, boolean> = {}
    for (const [k, v] of Object.entries(mapRef.value)) {
      if (!k.startsWith(prefix)) next[k] = v
    }
    mapRef.value = next
  }
}

async function resolveItem(
  item: LibraryGovernanceReleaseRecognitionItem,
  action: 'confirm_candidate' | 'mark_independent' | 'unmark_independent' | 'revert',
  candidate?: LibraryGovernanceRecognitionCandidateItem,
  confirmMode?: 'borrow_metadata' | 'confirm_edition' | 'mark_edition_only',
): Promise<void> {
  if (!api || busyKey.value) return
  if (action === 'confirm_candidate' && item.state === 'independent_local') {
    error.value = '该专辑已锁定为独立本地版，请先点击「解除独立本地版」后再操作候选。'
    return
  }
  if (action === 'confirm_candidate' && candidate && candidate.hardConflicts.length > 0) {
    error.value = '该候选存在硬冲突，不能直接确认采用。'
    return
  }
  const isWeak = candidate?.evidenceTier === 'weak'
  const mode: 'borrow_metadata' | 'confirm_edition' | 'mark_edition_only' | undefined = candidate
    ? (confirmMode ?? (isWeak ? 'borrow_metadata' : 'confirm_edition'))
    : undefined
  const allowWeakOverwrite = candidate ? Boolean(weakOverwriteAllowed.value[candKey(item, candidate)]) : false
  let applyFields: ConfirmableField[] | undefined
  let onlyFillMissing: boolean | undefined
  let keepOpenForVerification: boolean | undefined

  if (candidate && action === 'confirm_candidate') {
    if (isWeak) {
      onlyFillMissing = !allowWeakOverwrite
      // P1-A: 勾选「允许覆盖已有年份/标题」时严格只传 ['title', 'year']，绝不越界覆盖艺人/专辑！
      applyFields = allowWeakOverwrite ? ['title', 'year'] : ['title', 'artist', 'album', 'year']
      keepOpenForVerification = Boolean(borrowKeepOpen.value[candKey(item, candidate)])
    } else if (mode === 'mark_edition_only') {
      const pressing = getCandidatePressingConflicts(item, candidate)
      if (pressing.length > 0 && !pressingConflictAck.value[candKey(item, candidate)]) {
        error.value = '该候选存在发行地区或压盘版次冲突，请先勾选实物核对确认。'
        return
      }
      onlyFillMissing = true
    } else if (mode === 'borrow_metadata') {
      onlyFillMissing = true
      applyFields = ['title', 'artist', 'album', 'year']
      keepOpenForVerification = Boolean(borrowKeepOpen.value[candKey(item, candidate)])
    } else {
      const selected = getSelectedStrongFields(item, candidate)
      // P0-1: 零勾选严格禁用写入，绝不省略 applyFields 导致后端误覆盖全字段！
      if (selected.length === 0) {
        error.value = '请至少勾选一个允许写入的字段；若仅需记录实体版次而不修改曲目资料，请点击「仅记录版次」。'
        return
      }
      const pressing = getCandidatePressingConflicts(item, candidate)
      if (pressing.length > 0 && !pressingConflictAck.value[candKey(item, candidate)]) {
        error.value = '该候选存在发行地区或压盘版次冲突，请先勾选实物核对确认。'
        return
      }
      applyFields = selected
      onlyFillMissing = false
    }
  }

  busyKey.value = item.releaseUnitKey
  error.value = ''
  notice.value = ''
  try {
    const res = await api.resolveReleaseConflict({
      releaseUnitKey: item.releaseUnitKey,
      action,
      expectedState: item.state,
      expectedUpdatedAt: item.updatedAt,
      ...(item.recordVersion !== undefined ? { expectedVersion: item.recordVersion } : {}),
      ...(candidate
        ? {
            candidateSource: candidate.source,
            externalReleaseId: candidate.externalReleaseId,
            confirmMode: mode ?? (candidate.evidenceTier === 'weak' ? 'borrow_metadata' : 'confirm_edition'),
            ...(onlyFillMissing !== undefined ? { onlyFillMissing } : {}),
            ...(applyFields ? { applyFields } : {}),
            ...(keepOpenForVerification !== undefined ? { keepOpenForVerification } : {}),
          }
        : {}),
    })
    // E03 保护：任何状态切换（标记独立、解除独立、撤销、确认）立即清空该单元的实物核对勾选状态，强制重新核对！
    clearItemAckState(item.releaseUnitKey)
    if (action === 'confirm_candidate') {
      if (mode === 'mark_edition_only') {
        notice.value = `已仅记录实体版次「${candidate?.title ?? item.displayTitle}」（曲目字段 0 改动）。`
      } else if (res.affectedCount === 0) {
        notice.value =
          mode === 'borrow_metadata'
            ? (keepOpenForVerification
              ? `只记录选择，未修改曲目字段（保持待核验状态，原有已确认资料未受影响）。`
              : `只记录选择，未修改曲目字段（已保留现有资料状态）。`)
            : `只记录选择，未修改曲目字段（所选字段与当前资料一致，净改动 0 条）。`
      } else if (mode === 'borrow_metadata') {
        notice.value = `已借用「${candidate?.title ?? item.displayTitle}」缺失曲目资料（净变动 ${res.affectedCount} 条只读治理记录，未修改其他已确认字段，不提升为已核实实体版）。`
      } else {
        notice.value = `已核实并确认实体版次「${candidate?.title ?? item.displayTitle}」（仅按所选字段净变动 ${res.affectedCount} 条只读治理记录）。`
      }
    } else if (action === 'mark_independent') {
      notice.value =
        (res.preservedConflictCount ?? 0) > 0
          ? `已将「${item.displayTitle}」标记为独立本地版，保留 ${res.preservedConflictCount} 条后续人工编辑。`
          : `已将「${item.displayTitle}」标记为独立本地版，后续批量识别将自动跳过。`
    } else if (action === 'unmark_independent') {
      notice.value = `已解除「${item.displayTitle}」的独立本地版锁定，下次增量识别将立即重新纳入核验。`
    } else {
      notice.value =
        (res.preservedConflictCount ?? 0) > 0
          ? `已撤销「${item.displayTitle}」的自动识别结果（恢复 ${res.affectedCount} 条，保留 ${res.preservedConflictCount} 条后续人工编辑）。`
          : `已撤销「${item.displayTitle}」的识别结果并还原本地显示与曲目字段。`
    }
    await Promise.all([refreshConfig(), refreshList(false)])
    emit('updated')
  } catch (err) {
    error.value = err instanceof Error ? err.message : '提交冲突决策失败。'
  } finally {
    busyKey.value = ''
  }
}

function selectState(next: 'all' | LibraryGovernanceReleaseRecognitionState): void {
  if (stateFilter.value === next) return
  stateFilter.value = next
  void refreshList(true)
}

function prevPage(): void {
  if (offset.value <= 0) return
  offset.value = Math.max(0, offset.value - pageLimit)
  void refreshList(false)
}

function nextPage(): void {
  if (offset.value + pageLimit >= total.value) return
  offset.value += pageLimit
  void refreshList(false)
}

watch(
  [() => props.initialStateFilter, () => props.navigationNonce],
  ([next, nonce], [, prevNonce]) => {
    const forcedNav = nonce !== undefined && nonce !== prevNonce && nonce > 0
    if (!next && !forcedNav) return
    if (next) stateFilter.value = next
    if (forcedNav) {
      queryText.value = ''
      offset.value = 0
    }
    initialFilterApplied = true
    void refreshList(true)
    if (forcedNav) {
      benchRootRef.value?.focus?.({ preventScroll: true })
    }
  },
)

onMounted(() => {
  void refreshAll()
})

onBeforeUnmount(() => {
  stopPolling()
})
</script>

<template>
  <section ref="benchRootRef" tabindex="-1" class="rec-bench" :class="{ 'is-embedded': embedded }" aria-label="发行识别与冲突工作台">
    <header class="rec-header">
      <div class="rec-title-group">
        <h3 v-if="embedded">待确认与整张发行识别台账</h3>
        <h2 v-else>发行识别与冲突工作台</h2>
        <p>
          基于 CUE / 抓轨日志 TOC DiscID、条码、目录编号、多轨 AcoustID 与多源时长校验识别发行版次；100% 只读写入 Mousa 治理库，绝不修改 NAS 原文件。
        </p>
      </div>
      <div class="rec-actions">
        <button type="button" class="gov-btn-subtle" :disabled="loading" @click="settingsOpen = !settingsOpen">
          {{ settingsOpen ? '收起数据源设置' : '数据源与密钥' }}
        </button>
        <button
          v-if="isRunning"
          type="button"
          class="gov-btn-subtle"
          @click="stopRecognition"
        >
          停止识别
        </button>
        <template v-else>
          <button type="button" class="gov-btn-primary" :disabled="!api || loading" @click="startRecognition(true)">
            识别未匹配专辑
          </button>
          <button type="button" class="gov-btn-subtle" :disabled="!api || loading" @click="startRecognition(false)">
            全库核验
          </button>
        </template>
        <button type="button" class="gov-btn-ghost" :disabled="loading" @click="refreshAll">
          刷新
        </button>
      </div>
    </header>

    <div v-if="error" class="rec-banner is-error" role="alert">{{ error }}</div>
    <div v-if="notice" class="rec-banner is-notice" role="status">{{ notice }}</div>

    <!-- 运行进度 -->
    <div v-if="job && (job.state === 'running' || job.processedReleases > 0 || (job.remainingReleases ?? 0) > 0)" class="rec-job-card">
      <div class="rec-job-top">
        <strong>
          {{ job.state === 'running' ? '正在识别发行版次…' : job.state === 'completed' ? '最近一次识别已完成' : job.state === 'stopped' ? '识别任务已暂停' : '识别任务异常' }}
          <span v-if="job.onlyPending === false" class="rec-pill is-blue">全库核验</span>
          <span v-else-if="job.onlyPending === true" class="rec-pill is-muted">增量识别</span>
        </strong>
        <div class="rec-job-right">
          <span>本批 {{ job.processedReleases }} / {{ job.totalReleases }}（{{ progressPct }}%）</span>
          <span v-if="job.remainingReleases && job.remainingReleases > 0" class="rec-pill is-blue">
            尚余 {{ job.remainingReleases }} 张待识别
          </span>
          <button
            v-if="!isRunning && job.remainingReleases && job.remainingReleases > 0"
            type="button"
            class="gov-btn-primary rec-btn-sm"
            @click="startRecognition(job.onlyPending ?? true, job.nextCursor, job.rootId)"
          >
            继续下一批
          </button>
        </div>
      </div>
      <div class="rec-progress-track">
        <div class="rec-progress-bar" :style="{ width: `${progressPct}%` }" />
      </div>
      <div class="rec-job-stats">
        <span>精确版次 {{ job.exactEditionCount }}</span>
        <span>发行组 {{ job.releaseGroupCount }}</span>
        <span>华语补全 {{ job.localCuratedCount }}</span>
        <span>冲突待拍板 {{ job.conflictCount }}</span>
        <span>未收录 {{ job.unmatchedCount }}</span>
        <span>跳过 {{ job.skippedCount }}</span>
        <span v-if="job.totalEligibleReleases && job.totalEligibleReleases > job.totalReleases">
          全库待处理 {{ job.totalEligibleReleases }} 张
        </span>
        <span v-if="job.currentRelease" class="rec-job-current">当前：{{ job.currentRelease }}</span>
      </div>
    </div>

    <!-- 数据源设置面板 -->
    <section v-if="settingsOpen" class="rec-settings-card" aria-label="外部识别数据源设置">
      <div class="rec-source-badges">
        <span class="rec-pill" :class="sourceHealthMeta(config?.sourceHealth?.musicbrainz ?? 'ok').tone">
          MusicBrainz：{{ sourceHealthMeta(config?.sourceHealth?.musicbrainz ?? 'ok').label }}（免密钥 · 1 req/s）
        </span>
        <span class="rec-pill" :class="sourceHealthMeta(config?.sourceHealth?.discogs ?? (config?.discogsConfigured ? 'configured' : 'unconfigured')).tone">
          Discogs：{{ sourceHealthMeta(config?.sourceHealth?.discogs ?? (config?.discogsConfigured ? 'configured' : 'unconfigured')).label }}
        </span>
        <span class="rec-pill" :class="sourceHealthMeta(config?.sourceHealth?.acoustid ?? (config?.acoustIdConfigured ? 'configured' : 'unconfigured')).tone">
          AcoustID：{{ sourceHealthMeta(config?.sourceHealth?.acoustid ?? (config?.acoustIdConfigured ? 'configured' : 'unconfigured')).label }} · fpcalc {{ config?.fpcalcAvailable ? '可用 ✓' : '未安装' }}
        </span>
        <span class="rec-pill" :class="sourceHealthMeta(config?.sourceHealth?.netease ?? 'unconfigured').tone">
          网易云（弱补全）：{{ sourceHealthMeta(config?.sourceHealth?.netease ?? 'unconfigured').label }}
        </span>
        <span class="rec-pill" :class="sourceHealthMeta(config?.sourceHealth?.itunes ?? 'configured').tone">
          iTunes（弱补全）：{{ sourceHealthMeta(config?.sourceHealth?.itunes ?? 'configured').label }}
        </span>
      </div>
      <div class="rec-policy-row">
        <label class="rec-weak-toggle">
          <input
            type="checkbox"
            :checked="config?.autoBackfillEnabled !== false"
            :disabled="configSaving"
            @change="toggleRecognitionPolicy('autoBackfillEnabled', ($event.target as HTMLInputElement).checked)"
          />
          <span>1A · 空闲时自动续批巡航存量与新歌（新歌优先，播放/测量自动让路）</span>
        </label>
        <label class="rec-weak-toggle">
          <input
            type="checkbox"
            :checked="config?.autoNormalizeExactEnabled !== false"
            :disabled="configSaving"
            @change="toggleRecognitionPolicy('autoNormalizeExactEnabled', ($event.target as HTMLInputElement).checked)"
          />
          <span>2B · 唯一强证据零冲突精确版次自动规范歌名 / 专辑名 / 版次（仅写 Mousa 私有库，全量可撤回，绝不动非空年份与人工锁）</span>
        </label>
      </div>
      <div class="rec-token-grid">
        <label class="rec-token-field">
          <span>Discogs Personal Access Token（留空不改）</span>
          <div class="rec-token-row">
            <input
              v-model="discogsTokenInput"
              type="password"
              autocomplete="off"
              placeholder="输入新的 Discogs Token…"
              :disabled="configSaving"
            />
            <button
              v-if="config?.discogsConfigured"
              type="button"
              class="gov-btn-ghost"
              :disabled="configSaving"
              @click="saveConfig(true, false)"
            >
              清除
            </button>
          </div>
        </label>
        <label class="rec-token-field">
          <span>AcoustID Client Key（留空不改）</span>
          <div class="rec-token-row">
            <input
              v-model="acoustIdKeyInput"
              type="password"
              autocomplete="off"
              placeholder="输入新的 AcoustID Key…"
              :disabled="configSaving"
            />
            <button
              v-if="config?.acoustIdConfigured"
              type="button"
              class="gov-btn-ghost"
              :disabled="configSaving"
              @click="saveConfig(false, true)"
            >
              清除
            </button>
          </div>
        </label>
      </div>
      <div class="rec-settings-footer">
        <small v-if="config?.storageBackend === 'safe_storage'">
          密钥通过 macOS Keychain / Electron safeStorage 加密保存在独立私有保险库（0600），绝不写入 SQLite 治理库、不进入前端日志、不随快照导出。
        </small>
        <small v-else>
          当前密钥仅驻留本次运行内存，绝不写入 SQLite 治理库、不进入前端日志、不随快照导出。
        </small>
        <button
          type="button"
          class="gov-btn-primary"
          :disabled="configSaving || (!discogsTokenInput.trim() && !acoustIdKeyInput.trim())"
          @click="saveConfig(false, false)"
        >
          {{ configSaving ? '保存中…' : '保存密钥' }}
        </button>
      </div>
    </section>

    <!-- 状态统计卡片 / 筛选条 -->
    <div class="rec-filter-bar">
      <button
        type="button"
        class="rec-filter-chip"
        :class="{ active: stateFilter === 'all' }"
        @click="selectState('all')"
      >
        <span>全部</span>
        <strong>{{ Object.values(counts).reduce((a, b) => a + b, 0) }}</strong>
      </button>
      <button
        v-for="key in (['conflict_pending', 'exact_edition', 'release_group', 'local_curated', 'independent_local', 'unmatched'] as const)"
        :key="key"
        type="button"
        class="rec-filter-chip"
        :class="[{ active: stateFilter === key }, `tone-${stateMeta[key].tone}`]"
        @click="selectState(key)"
      >
        <span>{{ stateMeta[key].label }}</span>
        <strong>{{ counts[key] ?? 0 }}</strong>
      </button>
      <div class="rec-search-box">
        <input
          v-model="queryText"
          type="search"
          placeholder="搜索专辑、艺人、目录…"
          @keydown.enter="refreshList(true)"
        />
        <button type="button" class="gov-btn-subtle" :disabled="loading" @click="refreshList(true)">搜索</button>
      </div>
    </div>

    <!-- 列表 -->
    <div v-if="loading && !items.length" class="rec-empty">正在加载发行识别记录…</div>
    <div v-else-if="!items.length" class="rec-empty">
      <p v-if="stateFilter === 'conflict_pending'">当前没有需要人工拍板的发行冲突。</p>
      <p v-else>暂无符合条件的发行识别记录，点击上方「识别未匹配专辑」即可开始只读识别。</p>
    </div>

    <div v-else class="rec-list">
      <article v-for="item in items" :key="item.releaseUnitKey" class="rec-item-card">
        <div class="rec-item-head">
          <div class="rec-item-meta">
            <div class="rec-item-title-row">
              <span
                class="rec-state-badge"
                :class="isQueryDegradedUnmatched(item) ? 'tone-amber' : `tone-${stateMeta[item.state].tone}`"
              >
                {{ isQueryDegradedUnmatched(item) ? '查询受限（待重试）' : stateMeta[item.state].label }}
              </span>
              <h3>{{ item.displayTitle }}</h3>
              <span class="rec-artist">{{ item.displayArtist }}</span>
              <span v-if="item.confirmedByUser" class="rec-pill is-green">人工已确认</span>
              <span v-if="item.confidence > 0" class="rec-confidence">算法匹配度 {{ Math.round(item.confidence * 100) }}%</span>
              <span v-if="item.localYear" class="rec-pill is-muted">本地年份 {{ item.localYear }}</span>
              <span v-if="item.localEditionLabel" class="rec-pill is-muted">本地版次 {{ item.localEditionLabel }}</span>
              <span
                v-if="item.lastQueryStatus && item.lastQueryStatus !== 'ok' && item.lastQueryStatus !== 'not_found'"
                class="rec-pill is-amber-pill"
              >
                {{ queryStatusLabels[item.lastQueryStatus] ?? item.lastQueryStatus }}
              </span>
            </div>
            <p class="rec-dir">{{ item.relativeDir }}</p>
            <div v-if="item.conflictReasons.length" class="rec-conflict-tags">
              <span v-for="reason in item.conflictReasons" :key="reason" class="rec-conflict-tag">
                {{ translateReason(reason) }}
              </span>
            </div>
          </div>
          <div class="rec-item-actions">
            <button
              v-if="item.state === 'independent_local'"
              type="button"
              class="gov-btn-subtle"
              :disabled="busyKey === item.releaseUnitKey"
              @click="resolveItem(item, 'unmark_independent')"
            >
              解除独立本地版
            </button>
            <button
              v-else
              type="button"
              class="gov-btn-subtle"
              :disabled="busyKey === item.releaseUnitKey"
              @click="resolveItem(item, 'mark_independent')"
            >
              标记独立本地版
            </button>
            <button
              v-if="item.selected || item.batchId"
              type="button"
              class="gov-btn-ghost"
              :disabled="busyKey === item.releaseUnitKey"
              @click="resolveItem(item, 'revert')"
            >
              撤销并抑制
            </button>
          </div>
        </div>

        <!-- 候选对比列表 -->
        <div v-if="item.candidates.length" class="rec-candidates">
          <div
            v-for="cand in item.candidates"
            :key="`${cand.source}:${cand.externalReleaseId}`"
            class="rec-candidate-card"
            :class="{ 'is-selected': item.externalReleaseId === cand.externalReleaseId && item.primarySource === cand.source }"
          >
            <div class="rec-cand-top">
              <div class="rec-cand-info">
                <div class="rec-cand-badges">
                  <span class="rec-pill" :class="cand.evidenceTier === 'strong' ? 'is-blue' : 'is-teal'">
                    {{ sourceLabels[cand.source] ?? cand.source }}
                  </span>
                  <span class="rec-pill is-muted">匹配度 {{ Math.round(cand.score * 100) }}%</span>
                  <span class="rec-pill is-muted">{{ cand.trackCount }} 首</span>
                  <span class="rec-pill is-muted">
                    均差 {{ formatDeltaMs(cand.avgDurationDeltaMs) }} / 最大 {{ formatDeltaMs(cand.maxDurationDeltaMs) }}
                  </span>
                </div>
                <strong class="rec-cand-title">
                  {{ cand.title }} <span class="rec-cand-artist">· {{ cand.artist }}</span>
                </strong>
                <div class="rec-cand-facts">
                  <span v-if="cand.year">年份 {{ cand.year }}</span>
                  <span v-if="cand.country">地区 {{ cand.country }}</span>
                  <span v-if="cand.label">厂牌 {{ cand.label }}</span>
                  <span v-if="cand.catalogNumber">编号 {{ cand.catalogNumber }}</span>
                  <span v-if="cand.barcode">条码 {{ cand.barcode }}</span>
                  <span v-if="cand.editionLabel">版次 {{ cand.editionLabel }}</span>
                </div>
                <div
                  v-if="cand.evidenceTier === 'weak' && item.localYear && cand.year && item.localYear !== cand.year"
                  class="rec-cand-warn"
                >
                  弱源年份（{{ cand.year }}）与本地（{{ item.localYear }}）不同：默认仅补缺失字段、保留本地年份，且不修改版次。
                </div>
                <div
                  v-else-if="cand.evidenceTier === 'strong' && ((item.localEditionLabel && cand.editionLabel && item.localEditionLabel !== cand.editionLabel) || (item.localYear && cand.year && item.localYear !== cand.year))"
                  class="rec-cand-warn"
                >
                  <template v-if="item.localYear && cand.year && item.localYear !== cand.year">
                    候选年份（{{ cand.year }}）与本地（{{ item.localYear }}）不同；默认取消勾选「年份」以保留本地版次年份。
                  </template>
                  <template v-if="item.localEditionLabel && cand.editionLabel && item.localEditionLabel !== cand.editionLabel">
                    本地已有版次「{{ item.localEditionLabel }}」，默认不覆写为「{{ cand.editionLabel }}」。
                  </template>
                </div>
                <div v-if="getCandidatePressingConflicts(item, cand).length" class="rec-conflict-tags">
                  <span v-for="sc in getCandidatePressingConflicts(item, cand)" :key="sc" class="rec-conflict-tag">
                    版次反证：{{ translateReason(sc) }}
                  </span>
                </div>
                <div v-if="cand.hardConflicts.length" class="rec-conflict-tags">
                  <span v-for="hc in cand.hardConflicts" :key="hc" class="rec-conflict-tag">
                    硬冲突：{{ translateReason(hc) }}
                  </span>
                </div>
              </div>
              <div class="rec-cand-actions">
                <div v-if="item.state === 'independent_local'" class="rec-cand-warn">
                  已锁定为独立本地版，请先「解除独立本地版」再采用候选。
                </div>
                <label
                  v-if="cand.evidenceTier === 'strong' && !cand.hardConflicts.length && getCandidatePressingConflicts(item, cand).length > 0 && item.state !== 'independent_local'"
                  class="rec-weak-toggle"
                >
                  <input
                    v-model="pressingConflictAck[candKey(item, cand)]"
                    type="checkbox"
                    :disabled="busyKey === item.releaseUnitKey"
                  />
                  <span>已核实实物产地/压盘版次，仍按此版确认</span>
                </label>
                <div class="rec-cand-btn-row">
                  <button
                    v-if="cand.evidenceTier === 'strong' && !cand.hardConflicts.length"
                    type="button"
                    class="gov-btn-subtle"
                    :disabled="busyKey === item.releaseUnitKey || item.state === 'independent_local'"
                    @click="resolveItem(item, 'confirm_candidate', cand, 'borrow_metadata')"
                  >
                    仅补缺失资料
                  </button>
                  <button
                    type="button"
                    class="gov-btn-primary"
                    :disabled="busyKey === item.releaseUnitKey || item.state === 'independent_local' || cand.hardConflicts.length > 0 || (cand.evidenceTier === 'strong' && !canConfirmStrongEdition(item, cand))"
                    :title="
                      item.state === 'independent_local'
                        ? '请先解除独立本地版锁定'
                        : cand.hardConflicts.length > 0
                          ? '该候选存在硬冲突，不能直接确认采用'
                          : cand.evidenceTier === 'strong' && getSelectedStrongFields(item, cand).length === 0
                            ? '请至少勾选一个允许写入的字段，或在高级选项中使用「仅记录版次」'
                            : cand.evidenceTier === 'strong' && getCandidatePressingConflicts(item, cand).length > 0 && !pressingConflictAck[candKey(item, cand)]
                              ? '请先勾选实物产地/版次核实确认'
                              : undefined
                    "
                    @click="resolveItem(item, 'confirm_candidate', cand, cand.evidenceTier === 'weak' ? 'borrow_metadata' : 'confirm_edition')"
                  >
                    {{
                      cand.hardConflicts.length > 0
                        ? '存在硬冲突不可采用'
                        : item.state === 'independent_local'
                          ? '已锁定独立版'
                          : item.externalReleaseId === cand.externalReleaseId && item.confirmedByUser
                            ? '当前已采用'
                            : cand.evidenceTier === 'weak'
                              ? (weakOverwriteAllowed[candKey(item, cand)] ? '按所选覆盖年份/标题' : '仅补缺失资料')
                              : getSelectedStrongFields(item, cand).length === 0
                                ? '请展开勾选字段'
                                : '确认此实体版'
                    }}
                  </button>
                </div>
                <details v-if="!cand.hardConflicts.length && item.state !== 'independent_local'" class="rec-advanced-picks">
                  <summary>展开高级选项（仅记录版次 / 自定义字段）</summary>
                  <div class="rec-advanced-body">
                    <div v-if="cand.evidenceTier === 'strong'" class="rec-field-picks">
                      <label><input v-model="getStrongFields(item, cand).title" type="checkbox" :disabled="busyKey === item.releaseUnitKey" /><span>曲名</span></label>
                      <label><input v-model="getStrongFields(item, cand).artist" type="checkbox" :disabled="busyKey === item.releaseUnitKey" /><span>艺人</span></label>
                      <label><input v-model="getStrongFields(item, cand).album" type="checkbox" :disabled="busyKey === item.releaseUnitKey" /><span>专辑名</span></label>
                      <label v-if="cand.year"><input v-model="getStrongFields(item, cand).year" type="checkbox" :disabled="busyKey === item.releaseUnitKey" /><span>年份({{ cand.year }})</span></label>
                      <label v-if="cand.editionLabel"><input v-model="getStrongFields(item, cand).editionLabel" type="checkbox" :disabled="busyKey === item.releaseUnitKey" /><span>版次</span></label>
                    </div>
                    <label v-if="cand.evidenceTier === 'weak'" class="rec-weak-toggle">
                      <input
                        v-model="weakOverwriteAllowed[candKey(item, cand)]"
                        type="checkbox"
                        :disabled="busyKey === item.releaseUnitKey"
                      />
                      <span>仅允许覆盖已有年份/标题</span>
                    </label>
                    <label class="rec-weak-toggle">
                      <input
                        v-model="borrowKeepOpen[candKey(item, cand)]"
                        type="checkbox"
                        :disabled="busyKey === item.releaseUnitKey"
                      />
                      <span>借用后仍保留待核验（允许下次自动重查版次）</span>
                    </label>
                    <button
                      v-if="cand.evidenceTier === 'strong'"
                      type="button"
                      class="gov-btn-ghost rec-btn-sm"
                      :disabled="busyKey === item.releaseUnitKey || (getCandidatePressingConflicts(item, cand).length > 0 && !pressingConflictAck[candKey(item, cand)])"
                      title="仅登记实体发行版次，不修改任何曲目字段"
                      @click="resolveItem(item, 'confirm_candidate', cand, 'mark_edition_only')"
                    >
                      仅记录实体版次（曲目 0 改动）
                    </button>
                  </div>
                </details>
              </div>
            </div>

            <details v-if="cand.alignments.length" class="rec-alignments">
              <summary>查看音轨逐首时长对齐（{{ cand.alignments.length }} 首）</summary>
              <div class="rec-align-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>盘/轨</th>
                      <th>候选曲名</th>
                      <th>本地时长</th>
                      <th>候选时长</th>
                      <th>误差</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="al in cand.alignments" :key="`${al.localTrackId}-${al.discNumber}-${al.trackNumber}`">
                      <td>D{{ al.discNumber }}-{{ String(al.trackNumber).padStart(2, '0') }}</td>
                      <td>{{ al.externalTitle }}<small v-if="al.externalArtist"> · {{ al.externalArtist }}</small></td>
                      <td>{{ formatMs(al.localDurationMs) }}</td>
                      <td>{{ formatMs(al.externalDurationMs) }}</td>
                      <td :class="al.withinTolerance ? 'is-ok' : 'is-warn'">
                        {{ al.durationDeltaMs !== undefined ? formatDeltaMs(al.durationDeltaMs) : '-' }}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </details>
          </div>
        </div>
      </article>
    </div>

    <!-- 分页 -->
    <footer v-if="total > pageLimit" class="rec-pagination">
      <button type="button" class="gov-btn-subtle" :disabled="offset <= 0 || loading" @click="prevPage">上一页</button>
      <span>第 {{ Math.floor(offset / pageLimit) + 1 }} 页 · 共 {{ total }} 张发行单元</span>
      <button type="button" class="gov-btn-subtle" :disabled="offset + pageLimit >= total || loading" @click="nextPage">下一页</button>
    </footer>
  </section>
</template>

<style scoped>
.rec-bench {
  --edge: var(--mb-glass-border, rgba(128, 128, 128, 0.24));
  --faint: var(--mb-text-secondary, rgba(128, 128, 128, 0.85));
  --accent: var(--mb-accent, #cb453e);
  display: grid;
  gap: 16px;
  max-width: 1180px;
  margin: 0 auto;
  padding: 12px 4px 120px;
  font-size: 13.5px;
}

.rec-bench.is-embedded {
  max-width: none;
  margin: 0;
  padding: 6px 0 12px;
}

.rec-policy-row {
  display: grid;
  gap: 6px;
  padding: 8px 10px;
  border-radius: 8px;
  background: rgba(128, 128, 128, 0.06);
  margin-bottom: 10px;
}

.rec-advanced-picks {
  margin-top: 6px;
  font-size: 12.5px;
  color: var(--faint);
}

.rec-advanced-picks summary {
  cursor: pointer;
  user-select: none;
}

.rec-advanced-body {
  display: grid;
  gap: 6px;
  margin-top: 6px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--edge);
}

.rec-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 16px;
  flex-wrap: wrap;
}

.rec-title-group {
  flex: 1;
  min-width: 260px;
}

.rec-title-group h2 {
  margin: 0 0 6px;
  font-size: 22px;
  letter-spacing: -0.02em;
}

.rec-title-group p {
  margin: 0;
  color: var(--faint);
  line-height: 1.55;
}

.rec-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  align-items: center;
}

.rec-banner {
  padding: 10px 14px;
  border-radius: 10px;
  border: 1px solid var(--edge);
}
.rec-banner.is-error {
  color: light-dark(#ad2e24, #ff9685);
  background: color-mix(in srgb, #e0483e 12%, transparent);
}
.rec-banner.is-notice {
  color: light-dark(#18724b, #6ad0a1);
  background: color-mix(in srgb, #2da46e 12%, transparent);
}

.rec-job-card,
.rec-settings-card,
.rec-item-card {
  padding: 14px 16px;
  border-radius: 14px;
  border: 1px solid var(--edge);
  background: color-mix(in srgb, currentColor 4%, transparent);
  display: grid;
  gap: 10px;
}

.rec-job-top {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}

.rec-job-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.rec-btn-sm {
  padding: 4px 10px;
  font-size: 12px;
}

.is-error-pill {
  color: light-dark(#ad2e24, #ff9685);
  background: color-mix(in srgb, #e0483e 16%, transparent);
}

.is-amber-pill {
  color: light-dark(#9a5b00, #f5c369);
  background: color-mix(in srgb, #e59a24 18%, transparent);
}

.rec-cand-warn {
  font-size: 12px;
  color: light-dark(#9a5b00, #f5c369);
}

.rec-cand-actions {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
}

.rec-weak-toggle {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  color: var(--faint);
  cursor: pointer;
}

.rec-field-picks {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 2px;
  font-size: 12px;
  color: var(--faint);
}

.rec-field-picks label {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  cursor: pointer;
}

.rec-cand-btn-row {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  justify-content: flex-end;
}

.rec-progress-track {
  height: 6px;
  border-radius: 99px;
  background: color-mix(in srgb, currentColor 12%, transparent);
  overflow: hidden;
}

.rec-progress-bar {
  height: 100%;
  background: var(--accent);
  transition: width 0.25s ease;
}

.rec-job-stats {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
  color: var(--faint);
  font-size: 12.5px;
}

.rec-job-current {
  margin-left: auto;
  max-width: 340px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rec-source-badges {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.rec-token-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: 12px;
}

.rec-token-field {
  display: grid;
  gap: 6px;
  font-size: 12.5px;
  color: var(--faint);
}

.rec-token-row {
  display: flex;
  gap: 8px;
}

.rec-token-row input {
  flex: 1;
  min-width: 0;
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid var(--edge);
  background: transparent;
  color: inherit;
}

.rec-settings-footer {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}

.rec-settings-footer small {
  color: var(--faint);
}

.rec-filter-bar {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  align-items: center;
}

.rec-filter-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 11px;
  border-radius: 999px;
  border: 1px solid var(--edge);
  background: transparent;
  color: inherit;
  cursor: pointer;
  font-size: 12.5px;
}

.rec-filter-chip.active {
  background: var(--accent);
  color: #fff;
  border-color: transparent;
}

.rec-search-box {
  margin-left: auto;
  display: flex;
  gap: 6px;
}

.rec-search-box input {
  width: 210px;
  padding: 6px 10px;
  border-radius: 8px;
  border: 1px solid var(--edge);
  background: transparent;
  color: inherit;
}

.rec-list {
  display: grid;
  gap: 14px;
}

.rec-empty {
  padding: 28px;
  text-align: center;
  color: var(--faint);
  border: 1px dashed var(--edge);
  border-radius: 14px;
}

.rec-item-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 14px;
  flex-wrap: wrap;
}

.rec-item-meta {
  flex: 1;
  min-width: 240px;
  display: grid;
  gap: 5px;
}

.rec-item-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.rec-item-title-row h3 {
  margin: 0;
  font-size: 16px;
}

.rec-artist,
.rec-dir,
.rec-confidence {
  color: var(--faint);
  margin: 0;
  font-size: 12.5px;
}

.rec-item-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.rec-state-badge,
.rec-pill,
.rec-conflict-tag {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 600;
}

.tone-green,
.is-green {
  color: light-dark(#18724b, #6ad0a1);
  background: color-mix(in srgb, #2da46e 16%, transparent);
}

.tone-blue,
.is-blue {
  color: light-dark(#1661a7, #80c0ff);
  background: color-mix(in srgb, #2b82d9 16%, transparent);
}

.tone-teal,
.is-teal {
  color: light-dark(#0f766e, #5eead4);
  background: color-mix(in srgb, #14b8a6 16%, transparent);
}

.tone-amber,
.rec-conflict-tag {
  color: light-dark(#9a5b00, #f5c369);
  background: color-mix(in srgb, #e59a24 18%, transparent);
}

.tone-muted,
.is-muted {
  color: var(--faint);
  background: color-mix(in srgb, currentColor 10%, transparent);
}

.rec-conflict-tags {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.rec-candidates {
  display: grid;
  gap: 10px;
}

.rec-candidate-card {
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid var(--edge);
  background: color-mix(in srgb, currentColor 3%, transparent);
  display: grid;
  gap: 8px;
}

.rec-candidate-card.is-selected {
  border-color: color-mix(in srgb, #2da46e 60%, var(--edge));
}

.rec-cand-top {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  flex-wrap: wrap;
}

.rec-cand-info {
  flex: 1;
  min-width: 240px;
  display: grid;
  gap: 5px;
}

.rec-cand-badges {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.rec-cand-title {
  font-size: 14.5px;
}

.rec-cand-artist {
  font-weight: 400;
  color: var(--faint);
}

.rec-cand-facts {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
  color: var(--faint);
  font-size: 12px;
}

.rec-alignments summary {
  cursor: pointer;
  font-size: 12.5px;
  color: var(--faint);
}

.rec-align-scroll {
  margin-top: 8px;
  max-height: 220px;
  overflow: auto;
}

.rec-align-scroll table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}

.rec-align-scroll th,
.rec-align-scroll td {
  padding: 5px 6px;
  border-bottom: 1px solid var(--edge);
  text-align: left;
}

.rec-align-scroll .is-ok {
  color: light-dark(#18724b, #6ad0a1);
}

.rec-align-scroll .is-warn {
  color: light-dark(#ad2e24, #ff9685);
}

.rec-pagination {
  display: flex;
  justify-content: center;
  align-items: center;
  gap: 14px;
  color: var(--faint);
}
</style>
