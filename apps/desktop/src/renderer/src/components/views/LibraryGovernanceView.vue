<script setup lang="ts">
import IngestWorkbench from './IngestWorkbench.vue'
import ReleaseRecognitionWorkbench from './ReleaseRecognitionWorkbench.vue'
import LocalLyricsMatchDrawer from '../LocalLyricsMatchDrawer.vue'
import { useCorrections } from '../../manual-corrections.js'
import { simplify } from '../../../../shared/ingest-simplify.js'
import { PRIMARY_GENRE_CODES, getPrimaryGenreLabel, isPrimaryGenreCode, type PrimaryGenreCode } from '@music-bridge/contracts'
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import type {
  LibraryGovernanceArtistAliasRule,
  LibraryGovernanceArtworkBatchJobStatus,
  LibraryGovernanceBucket,
  LibraryGovernanceCoverCandidate,
  LibraryGovernanceCueSplitJobStatus,
  LibraryGovernanceCueSplitPreview,
  LibraryGovernanceDurationJobStatus,
  LibraryGovernanceFacetTrackItem,
  LibraryGovernanceFixKind,
  LibraryGovernanceFixPreview,
  LibraryGovernanceFolderAlignPreview,
  LibraryGovernanceHealthReport,
  LibraryGovernanceIssueItem,
  LibraryGovernanceIssuePage,
  LibraryGovernanceLyricsBatchJobStatus,
  LibraryGovernanceLyricsCandidate,
  LibraryGovernanceMultiEditionItem,
  LibraryGovernanceMultiEditionPage,
  LibraryGovernanceOnlineAlbumCandidate,
  LibraryGovernanceOnlineGenreEnrichJobStatus,
  LibraryGovernanceSacdExtractJobStatus,
  LibraryGovernanceSacdMasterRecord,
  LibraryGovernanceSnapshotSyncResult,
  LibraryGovernanceTrackRole,
  LibraryGovernanceVirtualCuePlan,
} from '@music-bridge/contracts'
import SidebarIcon from '../sidebar/SidebarIcon.vue'
import AcousticEngineSettings from '../settings/AcousticEngineSettings.vue'
import MusicAnalysisPanel from './MusicAnalysisPanel.vue'
import type { useBackgroundEngines } from '../../composables/useBackgroundEngines.js'

const corrections = useCorrections()
const activeWorkspace = ref<'governance' | 'ingest'>('governance')
const recognitionDrawerOpen = ref(false)
const recognitionDrawerFilter = ref<'all' | 'conflict_pending' | 'exact_edition' | 'release_group' | 'local_curated' | 'independent_local' | 'unmatched'>('conflict_pending')
const recognitionNavNonce = ref(0)
const recognitionSectionRef = ref<HTMLElement | null>(null)
function openRecognitionPanel(filter: 'all' | 'conflict_pending' | 'exact_edition' | 'release_group' | 'local_curated' | 'independent_local' | 'unmatched' = 'conflict_pending'): void {
  recognitionDrawerFilter.value = filter
  recognitionNavNonce.value += 1
  recognitionDrawerOpen.value = true
  void nextTick(() => {
    recognitionSectionRef.value?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  })
}
const reviewHistory = ref(false)
const groupName = ref('')
const confirmHide = ref(false)
const syncCover = defineModel<boolean>('syncCover',{default:false})
const syncLyrics = defineModel<boolean>('syncLyrics',{default:false})
const syncTags = defineModel<boolean>('syncTags',{default:false})
const sourceEnabled = computed(()=>corrections?.state.value.enabled===true)
const writeHint = computed(()=>sourceEnabled.value?'原件将先移入隔离区并保留恢复清单。':'当前仅保存到 Mousa。需要写回时请先在设置中允许修改源文件。')
const props = defineProps<{
  quickMode?: boolean
  health: LibraryGovernanceHealthReport | null
  healthLoading: boolean
  healthError: string
  activeBucket: LibraryGovernanceBucket
  issuePage: LibraryGovernanceIssuePage | null
  issueLoading: boolean
  issueQuery: string
  preview: LibraryGovernanceFixPreview | null
  previewLoading: boolean
  applyingFix: boolean
  undoingBatchId: string
  actionNotice: string
  actionError: string
  artistAliases: readonly LibraryGovernanceArtistAliasRule[]
  aliasesLoading: boolean
  coverTarget: LibraryGovernanceIssueItem | null
  coverSearchQuery: string
  coverCandidates: readonly LibraryGovernanceCoverCandidate[]
  localCoverCandidates: readonly LibraryGovernanceCoverCandidate[]
  coverSearching: boolean
  coverApplyingUrl: string
  coverOverwriteExisting: boolean
  artworkBatchJob: LibraryGovernanceArtworkBatchJobStatus | null
  durationJob: LibraryGovernanceDurationJobStatus | null
  cueSplitPreview: LibraryGovernanceCueSplitPreview | null
  cueSplitPreviewLoading: boolean
  cueSplittingTrackId: string
  cueSplitMarkAsMaster: boolean
  cueSplitJob: LibraryGovernanceCueSplitJobStatus | null
  virtualCueTarget: LibraryGovernanceIssueItem | null
  virtualCueSearchQuery: string
  onlineAlbums: readonly LibraryGovernanceOnlineAlbumCandidate[]
  onlineAlbumsLoading: boolean
  virtualCuePlan: LibraryGovernanceVirtualCuePlan | null
  virtualCueBuilding: boolean
  virtualCueApplying: boolean
  virtualCueWriteFile: boolean
  virtualCueMarkMaster: boolean
  folderAlignTarget: { rootId: string; relativeDir: string; label: string } | null
  folderAlignSearchQuery: string
  folderAlignPreview: LibraryGovernanceFolderAlignPreview | null
  folderAlignLoading: boolean
  folderAlignApplying: boolean
  manualEditTarget: LibraryGovernanceIssueItem | null
  manualEditSaving: boolean
  multiEditionPage: LibraryGovernanceMultiEditionPage | null
  multiEditionLoading: boolean
  pinningGroupKey: string
  lyricsTarget: LibraryGovernanceIssueItem | null
  lyricsSearchQuery: string
  lyricsCandidates: readonly LibraryGovernanceLyricsCandidate[]
  lyricsSearching: boolean
  lyricsApplyingId: string
  lyricsOverwriteExisting: boolean
  lyricsBatchJob: LibraryGovernanceLyricsBatchJobStatus | null
  snapshotSyncBusy: boolean
  lastSnapshotSync: LibraryGovernanceSnapshotSyncResult | null
  onlineGenreEnrichJob?: LibraryGovernanceOnlineGenreEnrichJobStatus | null
  sacdMasters?: readonly LibraryGovernanceSacdMasterRecord[]
  sacdMastersLoading?: boolean
  sacdExtractAvailable?: boolean
  sacdExtractBinaryPath?: string
  sacdExtractJob?: LibraryGovernanceSacdExtractJobStatus | null
  rescanningLibrary?: boolean
  removingRootId?: string
  backgroundEngines?: ReturnType<typeof useBackgroundEngines>
  focusEnginesNonce?: number
}>()

const emit = defineEmits<{
  back: []
  refresh: []
  'rescan-library': []
  'select-bucket': [bucket: LibraryGovernanceBucket]
  'search-issues': [query: string]
  'load-more': []
  'open-preview': [kind: LibraryGovernanceFixKind]
  'close-preview': []
  'confirm-apply-fix': [kind: LibraryGovernanceFixKind]
  'undo-batch': [batchId: string]
  'start-duration-scan': []
  'stop-duration-scan': []
  'load-artist-aliases': []
  'add-artist-alias': [payload: { aliasDisplay: string; canonicalName: string }]
  'remove-artist-alias': [aliasKey: string]
  'toggle-track-role': [item: LibraryGovernanceIssueItem]
  'open-cover-picker': [item: LibraryGovernanceIssueItem]
  'close-cover-picker': []
  'update:coverSearchQuery': [value: string]
  'update:coverOverwriteExisting': [value: boolean]
  'search-covers': []
  'apply-cover': [candidate: LibraryGovernanceCoverCandidate]
  'apply-custom-cover': [payload: { bytesBase64?: string; imageUrl?: string; sourceLabel?: string }]
  'start-artwork-batch': [bucket: 'missing-artwork' | 'low-res-artwork' | 'non-square-artwork']
  'stop-artwork-batch': []
  'remove-overlapping-root': [rootId: string]
  'open-cue-split-preview': [item: LibraryGovernanceIssueItem]
  'close-cue-split-preview': []
  'update:cueSplitMarkAsMaster': [value: boolean]
  'confirm-cue-split': []
  'start-cue-split-batch': []
  'stop-cue-split-batch': []
  'open-virtual-cue': [item: LibraryGovernanceIssueItem]
  'close-virtual-cue': []
  'update:virtualCueSearchQuery': [value: string]
  'search-online-albums': [query: string]
  'select-virtual-cue-album': [album: LibraryGovernanceOnlineAlbumCandidate]
  'build-silence-only-virtual-cue': []
  'back-virtual-cue-albums': []
  'update:virtualCueWriteFile': [value: boolean]
  'update:virtualCueMarkMaster': [value: boolean]
  'confirm-virtual-cue-split': [tracks: readonly { trackNumber: number; title: string; artist: string; startMs: number; endMs?: number }[]]
  'open-folder-align': [item: LibraryGovernanceIssueItem]
  'close-folder-align': []
  'update:folderAlignSearchQuery': [value: string]
  'select-folder-align-album': [album: LibraryGovernanceOnlineAlbumCandidate]
  'back-folder-align-albums': []
  'confirm-folder-align': []
  'reveal-in-finder': [item: { rootId?: string; relativePath?: string }]
  'open-manual-edit': [item: LibraryGovernanceIssueItem]
  'close-manual-edit': []
  'save-manual-edit': [payload: {
    trackId: string
    albumTrackIds?: readonly string[]
    title?: string
    artist?: string
    album?: string
    year?: number | null
    editionLabel?: string | null
    primaryGenre?: string
    role?: LibraryGovernanceTrackRole
  }]
  'load-more-multi-editions': []
  'pin-primary-edition': [payload: { groupKey: string; edition?: LibraryGovernanceMultiEditionItem; clear?: boolean }]
  'open-lyrics-modal': [item: LibraryGovernanceIssueItem]
  'close-lyrics-modal': []
  'update:lyricsSearchQuery': [value: string]
  'update:lyricsOverwriteExisting': [value: boolean]
  'search-lyrics': []
  'apply-lyrics': [candidate: LibraryGovernanceLyricsCandidate]
  'start-lyrics-batch': []
  'stop-lyrics-batch': []
  'export-snapshot': []
  'import-snapshot': []
  'start-online-genre-enrich': []
  'stop-online-genre-enrich': []
  'scan-sacd-masters': []
  'pick-sacd-extract-binary': []
  'start-sacd-extract': [assetIds?: readonly string[]]
  'stop-sacd-extract': []
  'play-facet-tracks': [tracks: readonly LibraryGovernanceFacetTrackItem[]]
}>()

const aliasModalOpen = ref(false)
const snapshotModalOpen = ref(false)
const newAliasInput = ref('')
const newCanonicalInput = ref('')
const aliasFilter = ref('')
const topRef = ref<HTMLElement | null>(null)
// 弹窗单独传送至 body，原页面不是它的 DOM 祖先。只聚焦本弹窗，关闭时还原入口。
const dialogClose = ref<HTMLButtonElement | null>(null)
watch(dialogClose, (button, _, onCleanup) => {
  if (!button) return
  const opener = document.activeElement
  button.focus({ preventScroll: true })
  onCleanup(() => {
    if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true })
  })
}, { flush: 'post' })

function keepDialogFocus(event: KeyboardEvent): void {
  if (event.key !== 'Tab' || !(event.currentTarget instanceof HTMLElement)) return
  const candidates = [...event.currentTarget.querySelectorAll<HTMLElement>(
    'button:enabled,input:enabled,textarea:enabled,select:enabled,summary,a[href],[tabindex="0"]',
  )].filter(item => item.tabIndex >= 0 && item.getClientRects().length > 0)
  const first = candidates[0], last = candidates.at(-1)
  if (!first || !last) return
  if (event.shiftKey ? document.activeElement === first : document.activeElement === last) {
    event.preventDefault()
    const target = event.shiftKey ? last : first
    target.focus()
  }
}
const detailPanelRef = ref<HTMLElement | null>(null)
const detailPulse = ref(false)
let detailPulseTimer: ReturnType<typeof setTimeout> | null = null

// 封面拖拽 / 粘贴 URL / 选文件
const coverDragOver = ref(false)
const coverPastedUrl = ref('')
const coverFileInputRef = ref<HTMLInputElement | null>(null)

function readImageFileAsBase64(file: File): void {
  if (!file.type.startsWith('image/')) return
  const target = props.coverTarget
  if (!target) return
  const reader = new FileReader()
  reader.onload = () => {
    if (target !== props.coverTarget || props.coverApplyingUrl) return
    if (typeof reader.result === 'string' && reader.result.startsWith('data:image/')) {
      emit('apply-custom-cover', {
        bytesBase64: reader.result,
        sourceLabel: `本机导入 · ${file.name || '剪贴板图片'}`,
      })
    }
  }
  reader.readAsDataURL(file)
}

function handleArtworkFileDrop(event: DragEvent): void {
  coverDragOver.value = false
  const file = event.dataTransfer?.files?.[0]
  if (file) readImageFileAsBase64(file)
}

function handleCoverFilePick(event: Event): void {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (file) readImageFileAsBase64(file)
  input.value = ''
}

function handleCoverPaste(event: ClipboardEvent): void {
  const items = event.clipboardData?.items
  if (!items) return
  for (const it of items) {
    if (it.type.startsWith('image/')) {
      const f = it.getAsFile()
      if (f) {
        event.preventDefault()
        readImageFileAsBase64(f)
        return
      }
    }
  }
}

const enginesPanelRef = ref<HTMLElement | null>(null)
const enginesDrawerOpen = ref(false)
const webSearchCopiedHint = ref('')

// 单张专辑 / 单曲手动纠错（纯只读查询 + 复用现有私有库封面/歌词/标签弹窗，绝不干扰后台自动流水线）
const manualLookupOpen = ref(false)
const manualLookupQuery = ref('')
const manualLookupLoading = ref(false)
const manualLookupError = ref('')
const manualLookupResults = ref<readonly LibraryGovernanceFacetTrackItem[]>([])
const manualLookupTotal = ref(0)
let manualLookupSeq = 0

async function runManualLookup(): Promise<void> {
  const api = window.musicBridge?.libraryGovernance
  const q = manualLookupQuery.value.trim()
  if (!api?.listTracksByFacet || !q) {
    manualLookupResults.value = []
    manualLookupTotal.value = 0
    manualLookupError.value = ''
    return
  }
  const seq = ++manualLookupSeq
  manualLookupLoading.value = true
  manualLookupError.value = ''
  try {
    const page = await api.listTracksByFacet({ query: q, limit: 24, offset: 0 })
    if (seq !== manualLookupSeq) return
    manualLookupResults.value = page.items
    manualLookupTotal.value = page.total
  } catch (err) {
    if (seq !== manualLookupSeq) return
    manualLookupError.value = err instanceof Error ? err.message : '搜索曲库失败，请稍后重试'
  } finally {
    if (seq === manualLookupSeq) manualLookupLoading.value = false
  }
}

watch(() => props.manualEditSaving, (saving, prev) => {
  if (prev && !saving && !props.manualEditTarget && manualLookupOpen.value && manualLookupQuery.value.trim()) {
    void runManualLookup()
  }
})

function relativeDirOf(relativePath: string): string {
  const idx = relativePath.lastIndexOf('/')
  return idx >= 0 ? relativePath.slice(0, idx) : ''
}

function openManualCoverCorrection(tr: LibraryGovernanceFacetTrackItem): void {
  emit('open-cover-picker', {
    id: `manual-cover:${tr.trackId}`,
    bucket: 'low-res-artwork',
    rootId: tr.rootId,
    relativePath: relativeDirOf(tr.relativePath),
    title: tr.album || tr.title,
    artist: tr.artist,
    album: tr.album,
    ...(tr.audioFormat ? { audioFormat: tr.audioFormat } : {}),
    reason: '手动替换单张专辑封面（写入 Mousa 私有封面库）',
    applied: false,
  })
}

function openManualLyricsCorrection(tr: LibraryGovernanceFacetTrackItem): void {
  emit('open-lyrics-modal', {
    id: `manual-lyrics:${tr.trackId}`,
    bucket: 'missing-lyrics',
    trackId: tr.trackId,
    rootId: tr.rootId,
    relativePath: tr.relativePath,
    title: tr.title,
    artist: tr.artist,
    album: tr.album,
    ...(tr.audioFormat ? { audioFormat: tr.audioFormat } : {}),
    reason: '手动替换单曲同步歌词（写入 Mousa 私有歌词库）',
    applied: false,
  })
}

function openManualTagCorrection(tr: LibraryGovernanceFacetTrackItem): void {
  emit('open-manual-edit', {
    id: `manual-edit:${tr.trackId}`,
    bucket: 'missing-metadata',
    trackId: tr.trackId,
    rootId: tr.rootId,
    relativePath: tr.relativePath,
    title: tr.title,
    artist: tr.artist,
    album: tr.album,
    ...(tr.year !== undefined ? { year: tr.year } : {}),
    ...(tr.editionLabel ? { editionLabel: tr.editionLabel } : {}),
    ...(tr.role ? { role: tr.role } : {}),
    ...(tr.primaryGenre ? { primaryGenre: tr.primaryGenre } : {}),
    ...(tr.audioFormat ? { audioFormat: tr.audioFormat } : {}),
    reason: '手动编辑单曲标签、年份、版次与流派',
    applied: false,
  })
}

function openWebCoverSearch(site: 'douban' | 'bing' | 'google'): void {
  const q = (props.coverSearchQuery || [props.coverTarget?.artist, props.coverTarget?.album].filter(Boolean).join(' ')).trim()
  if (!q) return
  const encoded = encodeURIComponent(`${q} 专辑封面`)
  const url = site === 'douban'
    ? `https://search.douban.com/music/subject_search?search_text=${encodeURIComponent(q)}`
    : site === 'bing'
      ? `https://www.bing.com/images/search?q=${encoded}`
      : `https://www.google.com/search?tbm=isch&q=${encoded}`
  try {
    void navigator.clipboard?.writeText(q)
    webSearchCopiedHint.value = `已在浏览器打开搜索页（已复制“${q}”），找好图后拖入或按 ⌘V 直接粘贴即可`
  } catch {
    webSearchCopiedHint.value = '已在浏览器打开搜索页，找好图后拖入或按 ⌘V 直接粘贴即可'
  }
  window.open(url, '_blank', 'noopener,noreferrer')
}

watch(() => props.focusEnginesNonce, nonce => {
  if (!nonce) return
  enginesDrawerOpen.value = true
  void nextTick(() => {
    enginesPanelRef.value?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  })
})

function submitPastedCoverUrl(): void {
  const url = coverPastedUrl.value.trim()
  if (!/^https?:\/\//iu.test(url)) return
  emit('apply-custom-cover', { imageUrl: url, sourceLabel: '粘贴图片链接' })
  coverPastedUrl.value = ''
}

// 单条手工编辑表单草稿（记录打开时的初始快照，保存时仅提交用户实际修改的字段，避免误清未改动版次/年份）
const applyAlbum = ref(false)
const editAlbumContext = computed(()=>props.quickMode ? corrections?.album.value : undefined)
const reviews = computed(()=>corrections?.reviews.value ?? new Map<string,string>())
watch(()=>props.health,()=>{ if(!props.quickMode) void corrections?.refresh().catch(()=>{}) },{immediate:true})
const reviewCount = computed(()=>{
  const counts=new Map<string,number>()
  for (const key of reviews.value.keys()) {
    const [bucket] = JSON.parse(key)
    counts.set(bucket,(counts.get(bucket)??0)+1)
  }
  return counts
})
function reviewed(item:LibraryGovernanceIssueItem) {
  return corrections && reviews.value.get(corrections.reviewKey(item))
}
const visibleIssues = computed(()=>props.issuePage?.items.filter(item=>reviewHistory.value || !reviewed(item))??[])
function correctChinese() {
  if(!corrections?.chinese.value)return
  for(const field of [editTitle, editAlbum, editArtist, editEditionLabel]) {
    if(!/[ぁ-ヿ가-힣]/u.test(field.value)) field.value=simplify(field.value)
  }
}
async function saveGrouping(group:string){
  const albumId=editAlbumContext.value?.id
  if(!albumId||!corrections)return
  if(await corrections.perform({action:'group',albumId,group}))groupName.value=group
}
async function hideTrack(){
  const trackId=props.manualEditTarget?.trackId
  if(!trackId||!corrections)return
  if(!confirmHide.value){confirmHide.value=true;return}
  if(await corrections.perform({action:'hide',trackId}))emit('close-manual-edit')
}
const editTitle = ref('')
const editArtist = ref('')
const editAlbum = ref('')
const editYear = ref('')
const editEditionLabel = ref('')
const editGenre = ref<PrimaryGenreCode | ''>('')
const editRole = ref<LibraryGovernanceTrackRole>('playable_track')
let initialManualEditDraft = {
  title: '',
  artist: '',
  album: '',
  year: '',
  editionLabel: '',
  genre: '' as PrimaryGenreCode | '',
  role: 'playable_track' as LibraryGovernanceTrackRole,
}

const confirmDiscard = ref(false)
const keepEditing = ref<HTMLButtonElement | null>(null)
function requestManualClose(): void {
  if (props.manualEditSaving || !props.manualEditTarget) return
  const old = initialManualEditDraft
  const group = corrections?.groups.value.get(editAlbumContext.value?.id ?? '') ?? ''
  if (editTitle.value !== old.title || editArtist.value !== old.artist || editAlbum.value !== old.album ||
    editYear.value !== old.year || editEditionLabel.value !== old.editionLabel ||
    editGenre.value !== old.genre || editRole.value !== old.role || groupName.value !== group) {
    confirmDiscard.value = true
    void nextTick(() => keepEditing.value?.focus())
    return
  }
  emit('close-manual-edit')
}
watch(() => props.manualEditTarget, item => {
  confirmDiscard.value = false
  if (!item) return
  groupName.value=corrections?.groups.value.get(editAlbumContext.value?.id??'')??''
  confirmHide.value=false
  applyAlbum.value=false
  const title = (item.proposedTitle || item.title || '').trim()
  const artist = (item.proposedArtist || item.artist || '').trim()
  const album = (item.proposedAlbum || item.album || '').trim()
  const y = item.proposedYear ?? item.year
  const year = y !== undefined ? String(y) : ''
  const editionLabel = (item.proposedEditionLabel || item.editionLabel || '').trim()
  const role: LibraryGovernanceTrackRole = item.role ?? 'playable_track'
  const genre: PrimaryGenreCode | '' = isPrimaryGenreCode(item.primaryGenre) ? item.primaryGenre : ''
  editTitle.value = title
  editArtist.value = artist
  editAlbum.value = album
  editYear.value = year
  editEditionLabel.value = editionLabel
  editRole.value = role
  editGenre.value = genre
  initialManualEditDraft = { title, artist, album, year, editionLabel, genre, role }
}, { immediate: true })

function submitManualEdit(): void {
  const item = props.manualEditTarget
  if (!item?.trackId) return
  const nextTitle = editTitle.value.trim()
  const nextArtist = editArtist.value.trim()
  const nextAlbum = editAlbum.value.trim()
  const nextYearStr = editYear.value.trim()
  const parsedYear = nextYearStr ? Number.parseInt(nextYearStr, 10) : null
  const validYear = parsedYear !== null && Number.isSafeInteger(parsedYear) && parsedYear >= 1900 && parsedYear <= 2100 ? parsedYear : null
  const nextEdition = editEditionLabel.value.trim()

  const payload: {
    trackId: string
    title?: string
    artist?: string
    album?: string
    year?: number | null
    editionLabel?: string | null
    primaryGenre?: string
    role?: LibraryGovernanceTrackRole
  } = { trackId: item.trackId }

  let changed = false
  if (nextTitle && nextTitle !== initialManualEditDraft.title) {
    payload.title = nextTitle
    changed = true
  }
  if (nextArtist && nextArtist !== initialManualEditDraft.artist) {
    payload.artist = nextArtist
    changed = true
  }
  if (nextAlbum && nextAlbum !== initialManualEditDraft.album) {
    payload.album = nextAlbum
    changed = true
  }
  if (nextYearStr !== initialManualEditDraft.year) {
    if (nextYearStr === '' && initialManualEditDraft.year !== '') {
      payload.year = null
      changed = true
    } else if (validYear !== null) {
      payload.year = validYear
      changed = true
    }
  }
  if (nextEdition !== initialManualEditDraft.editionLabel) {
    payload.editionLabel = nextEdition || null
    changed = true
  }
  if (editGenre.value && editGenre.value !== initialManualEditDraft.genre) {
    payload.primaryGenre = editGenre.value
    changed = true
  }
  if (editRole.value !== initialManualEditDraft.role) {
    payload.role = editRole.value
    changed = true
  }

  if (!changed) {
    emit('close-manual-edit')
    return
  }
  const albumTrackIds = applyAlbum.value && corrections && editAlbumContext.value &&
    (payload.album !== undefined || payload.editionLabel !== undefined || payload.year !== undefined)
    ? corrections.tracks.value.map(t=>t.id) : undefined
  emit('save-manual-edit', albumTrackIds ? {...payload, albumTrackIds} : payload)
}

function addVirtualCueSplitPoint(): void {
  const list = editedVirtualTracks.value
  const last = list[list.length - 1]
  const nextNum = list.length + 1
  const totalMs = props.virtualCuePlan?.audioTotalDurationMs ?? 0
  const lastStart = last ? parseTimeToMs(last.startTimeText) : 0
  const midMs = totalMs > lastStart + 4000 ? Math.round((lastStart + totalMs) / 2) : lastStart + 180_000
  list.push({
    trackNumber: nextNum,
    title: `Track ${String(nextNum).padStart(2, '0')}`,
    artist: props.virtualCuePlan?.artist || '',
    startTimeText: formatMs(midMs),
    snapStatus: 'snapped',
    outputFileName: `${String(nextNum).padStart(2, '0')} Track ${String(nextNum).padStart(2, '0')}`,
  })
}

function removeVirtualCueSplitPoint(idx: number): void {
  if (idx <= 0 || editedVirtualTracks.value.length <= 2) return
  editedVirtualTracks.value.splice(idx, 1)
  editedVirtualTracks.value.forEach((row, i) => {
    row.trackNumber = i + 1
  })
}

// 虚拟 CUE 可微调草稿行
const editedVirtualTracks = ref<Array<{
  trackNumber: number
  title: string
  artist: string
  startTimeText: string
  snapStatus: 'start' | 'snapped' | 'gapless-warning'
  snapOffsetMs?: number
  outputFileName: string
}>>([])

function parseTimeToMs(text: string): number {
  const m = /^(\d{1,3}):(\d{1,2})(?:\.(\d{1,3}))?$/u.exec(text.trim())
  if (!m) return 0
  const mins = Number.parseInt(m[1]!, 10)
  const secs = Number.parseInt(m[2]!, 10)
  const ms = m[3] ? Number.parseInt(m[3].padEnd(3, '0'), 10) : 0
  return Math.max(0, mins * 60_000 + secs * 1000 + ms)
}

watch(() => props.virtualCuePlan, plan => {
  if (!plan) {
    editedVirtualTracks.value = []
    return
  }
  editedVirtualTracks.value = plan.tracks.map(t => ({
    trackNumber: t.trackNumber,
    title: t.title,
    artist: t.artist,
    startTimeText: formatMs(t.startMs),
    snapStatus: t.snapStatus,
    ...(t.snapOffsetMs !== undefined ? { snapOffsetMs: t.snapOffsetMs } : {}),
    outputFileName: t.outputFileName,
  }))
}, { immediate: true })

function submitVirtualCueSplit(): void {
  const plan = props.virtualCuePlan
  if (!plan || !editedVirtualTracks.value.length) return
  const tracks = editedVirtualTracks.value.map((row, idx) => {
    const startMs = idx === 0 ? 0 : parseTimeToMs(row.startTimeText)
    const nextRow = editedVirtualTracks.value[idx + 1]
    const endMs = nextRow ? parseTimeToMs(nextRow.startTimeText) : plan.audioTotalDurationMs
    return {
      trackNumber: row.trackNumber,
      title: row.title.trim() || `Track ${row.trackNumber}`,
      artist: row.artist.trim() || plan.artist,
      startMs,
      ...(endMs > startMs ? { endMs } : {}),
    }
  })
  emit('confirm-virtual-cue-split', tracks)
}

function openBucketAndScroll(bucket: LibraryGovernanceBucket): void {
  emit('select-bucket', bucket)
  detailPulse.value = false
  void nextTick(() => {
    detailPanelRef.value?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    detailPulse.value = true
    if (detailPulseTimer) clearTimeout(detailPulseTimer)
    detailPulseTimer = setTimeout(() => {
      detailPulse.value = false
      detailPulseTimer = null
    }, 900)
  })
}

function scrollToTop(): void {
  topRef.value?.scrollIntoView({ behavior: 'smooth', block: 'start' })
}

function pendingCountForBucket(bucket: LibraryGovernanceBucket): number {
  const h = props.health
  if (!h) return 0
  if (bucket === 'whole-disc-with-splits') return Math.max(0, h.wholeDiscWithSplitsTotal - h.wholeDiscMarkedCount)
  return bucketCount(bucket)
}

const scoreTone = computed(() => {
  const s = props.health?.healthScore ?? 0
  if (s >= 85) return 'is-good'
  if (s >= 60) return 'is-warn'
  return 'is-alert'
})

const formatEntries = computed(() => {
  const fmts = props.health?.formats ?? {}
  return Object.entries(fmts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 7)
})

const durationUnresolvedCount = computed(() => props.health?.durationUnresolvedCount ?? 0)
const durationPct = computed<number | null>(() => {
  if (props.durationJob?.state === 'running') {
    const total = props.durationJob.totalTracks ?? 0
    if (total <= 0) return null
    return Math.min(100, Math.round(((props.durationJob.cachedCount ?? 0) / total) * 100))
  }
  const h = props.health
  if (!h) return null
  const resolved = h.durationResolvedCount ?? 0
  const missing = h.durationMissingCount ?? 0
  const unresolved = h.durationUnresolvedCount ?? 0
  const total = resolved + missing + unresolved
  if (total <= 0) return null
  return Math.min(100, Math.round((resolved / total) * 100))
})

const wholeDiscUnmarked = computed(() => {
  if (!props.health) return 0
  return Math.max(0, bucketCount('whole-disc-with-splits') - props.health.wholeDiscMarkedCount)
})

const filteredAliases = computed(() => {
  const q = aliasFilter.value.trim().toLowerCase()
  if (!q) return props.artistAliases
  return props.artistAliases.filter(
    r => r.aliasDisplay.toLowerCase().includes(q) || r.canonicalName.toLowerCase().includes(q),
  )
})

const bucketMeta: Record<LibraryGovernanceBucket, { label: string; hint: string; fixKind?: LibraryGovernanceFixKind }> = {
  'overlapping-roots': {
    label: '重复嵌套目录',
    hint: '仅移除重复子目录登记，绝不删除磁盘上任何音频文件。',
  },
  'whole-disc-with-splits': {
    label: '整轨母带（已有分轨）',
    hint: '完整保留原 WAV/APE 整轨文件供录音模块使用，仅在日常推荐中归类隐藏。',
    fixKind: 'mark-whole-disc-masters',
  },
  'standalone-whole-disc': {
    label: '纯整轨专辑清单',
    hint: '目录内含整轨+CUE（含自动宽容救活的失败 CUE），支持无损分轨并自动标记原整轨为录音母带。',
  },
  'uncued-whole-disc': {
    label: '无 CUE 疑似整轨',
    hint: '彻底无 .cue 文件的大体积整轨；支持联网曲目表 + 静音谷底生成虚拟 CUE 分轨，或保留为录音母带。',
  },
  mojibake: {
    label: 'GBK / Big5 编码乱码',
    hint: '确定性无损还原老文件 ID3v1 误读乱码，支持一键撤回。',
    fixKind: 'repair-mojibake',
  },
  'artist-aliases': {
    label: '艺人名规范合并',
    hint: '合并简繁与中英文/曾用名（王靖雯→王菲、G.E.M.→邓紫棋等），保留原名可检索。',
    fixKind: 'normalize-artists',
  },
  'missing-metadata': {
    label: '缺失标签智能补全',
    hint: '覆盖 WAV / FLAC / DFF / APE，绝不将 WAV 转 FLAC，所有补全写入独立治理库。',
    fixKind: 'infer-missing-metadata',
  },
  'generic-track-names': {
    label: '无名音轨对齐 (Track 01)',
    hint: '集中列出曲名缺失或仅为 Track 01 / 01.wav 的专辑目录，一键按在线官方曲目表按时长精准对齐。',
  },
  'edition-badges': {
    label: '多版本发烧徽章',
    hint: '按 Roon 理念保留各独立版本专辑目录，自动提取版次/母带徽章（如 香港限量黑胶版、K2HD、Hi-Res 24-96、DSD），并用于推荐优选。',
    fixKind: 'extract-editions',
  },
  'multi-editions': {
    label: '多版本专辑 · 首选锁定',
    hint: '按 Roon Versions 理念聚合同一专辑的多个独立版本目录，可手动锁定首选版本，让每日 35 首与 11 大纯本地频道最优先推送。',
  },
  'missing-artwork': {
    label: '缺失专辑封面',
    hint: '从本地图片、内嵌封面或在线来源补图。也可拖入图片。默认只保存到 Mousa。',
  },
  'low-res-artwork': {
    label: '低分辨率封面 (<400px)',
    hint: '可选升级为 1000×1000 高清官方封面，仅在确认替换时写入。',
  },
  'non-square-artwork': {
    label: '非方形扫描封面',
    hint: '长宽比偏差超过 15% 的扫描图，可选升级为标准方形封面。',
  },
  'missing-lyrics': {
    label: '同步歌词补齐（多源时间轴）',
    hint: '为缺少歌词的单曲通过网易云 / QQ / 酷狗 / 酷我 / LRCLIB 五路多源精准检索同步歌词（默认安全写入 Mousa 私有歌词库，不改写源目录）。',
  },
  'rejected-files': {
    label: '扫描被拒文件诊断',
    hint: '展示扫描器真实拒收原因（PARSE_FAILED / UNSUPPORTED 等），一键在 Finder 中定位核查源文件。',
  },
  'unclassified-genre': {
    label: '流派待确认与待保存',
    hint: '有依据的分类建议可保存到 Mousa。证据不足的曲目保留待确认，语种和流派分开判断。',
    fixKind: 'classify-genre-language',
  },
  'sacd-iso-masters': {
    label: 'SACD .iso 母盘资产',
    hint: '识别 Scarlet Book SACD 镜像并自动关联同目录已解包 DSF/DFF；支持通过 sacd_extract 安全解包，绝不删除原始 .iso 母盘。',
  },
}

const bucketOrder: readonly LibraryGovernanceBucket[] = [
  'overlapping-roots',
  'whole-disc-with-splits',
  'standalone-whole-disc',
  'uncued-whole-disc',
  'mojibake',
  'artist-aliases',
  'missing-metadata',
  'generic-track-names',
  'edition-badges',
  'multi-editions',
  'unclassified-genre',
  'sacd-iso-masters',
  'missing-artwork',
  'low-res-artwork',
  'non-square-artwork',
  'missing-lyrics',
  'rejected-files',
]

function bucketCount(bucket: LibraryGovernanceBucket): number {
  return Math.max(0,rawBucketCount(bucket) - (reviewCount.value.get(bucket)??0))
}
function rawBucketCount(bucket: LibraryGovernanceBucket): number {
  const h = props.health
  if (!h) return 0
  switch (bucket) {
    case 'overlapping-roots': return h.overlappingRootsCount
    case 'whole-disc-with-splits': return h.wholeDiscWithSplitsTotal
    case 'standalone-whole-disc': return h.standaloneWholeDiscCount
    case 'uncued-whole-disc': return h.uncuedWholeDiscCount
    case 'mojibake': return h.mojibakePendingCount
    case 'artist-aliases': return h.artistAliasPendingCount
    case 'missing-metadata': return h.inferableMissingMetadataCount
    case 'generic-track-names': return h.genericTrackDirsCount
    case 'edition-badges': return h.editionPendingCount
    case 'multi-editions': return h.multiEditionGroupsCount
    case 'unclassified-genre': return h.unclassifiedGenreCount ?? 0
    case 'sacd-iso-masters': return h.sacdIsoMastersTotal ?? 0
    case 'missing-artwork': return h.artworkMissingCount
    case 'low-res-artwork': return h.artworkLowResCount
    case 'non-square-artwork': return h.artworkNonSquareCount
    case 'missing-lyrics': return h.missingLyricsCount
    case 'rejected-files': return h.rejectedFilesCount
  }
}

function openAliasManager(): void {
  aliasModalOpen.value = true
  emit('load-artist-aliases')
}

function submitNewAlias(): void {
  const aliasDisplay = newAliasInput.value.trim()
  const canonicalName = newCanonicalInput.value.trim()
  if (!aliasDisplay || !canonicalName) return
  emit('add-artist-alias', { aliasDisplay, canonicalName })
  newAliasInput.value = ''
  newCanonicalInput.value = ''
}

function formatTime(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function formatMs(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return '--:--'
  const totalSec = Math.round(ms / 1000)
  const m = Math.floor(totalSec / 60)
  const s = totalSec % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

const cueSplitBatchPct = computed(() => {
  const job = props.cueSplitJob
  if (!job || job.totalDiscs <= 0) return 0
  return Math.min(100, Math.round((job.processedDiscs / job.totalDiscs) * 100))
})

const artworkBatchPct = computed(() => {
  const job = props.artworkBatchJob
  if (!job || job.totalAlbums <= 0) return 0
  return Math.min(100, Math.round((job.processedAlbums / job.totalAlbums) * 100))
})

const lyricsBatchPct = computed(() => {
  const job = props.lyricsBatchJob
  if (!job || job.totalTracks <= 0) return 0
  return Math.min(100, Math.round((job.processedTracks / job.totalTracks) * 100))
})

const genreEnrichPct = computed(() => {
  const job = props.onlineGenreEnrichJob
  if (!job || job.totalAlbums <= 0) return 0
  return Math.min(100, Math.round((job.processedAlbums / job.totalAlbums) * 100))
})

const sacdExtractPct = computed(() => {
  const job = props.sacdExtractJob
  if (!job || job.totalMasters <= 0) return 0
  return Math.min(100, Math.round((job.processedMasters / job.totalMasters) * 100))
})

const multiEditionAllPinned = computed(() => {
  const h = props.health
  if (!h || h.multiEditionGroupsCount <= 0) return false
  return (h.multiEditionPinnedCount ?? 0) >= h.multiEditionGroupsCount
})

// ── 媒体处理中心：3 秒读懂全库状态的核心聚合指标 ──
const bgSnapshot = computed(() => props.backgroundEngines?.snapshot.value ?? null)
const bgTasks = computed(() => bgSnapshot.value?.tasks ?? [])
const autoPipeline = computed(() => bgSnapshot.value?.autoPipeline ?? null)
const acousticModel = computed(() => bgSnapshot.value?.acousticModel ?? null)

const scanTask = computed(() => bgTasks.value.find(t => t.id === 'library-scan') ?? null)
const releaseRecognitionTask = computed(() => bgTasks.value.find(t => t.id === 'release-recognition') ?? null)
const loudnessTask = computed(() => bgTasks.value.find(t => t.id === 'loudness-scan') ?? null)
const acousticTask = computed(() => bgTasks.value.find(t => t.id === 'acoustic-index') ?? null)

const isScanningNow = computed(() => Boolean(props.rescanningLibrary) || scanTask.value?.state === 'running')
const isPipelineRunning = computed(() => autoPipeline.value?.state === 'running')
const isPipelineArmed = computed(() => autoPipeline.value?.state === 'armed_after_scan')

const autoRulesPendingTotal = computed(() => {
  const h = props.health
  if (!h) return 0
  return h.mojibakePendingCount
    + h.artistAliasPendingCount
    + h.inferableMissingMetadataCount
    + h.editionPendingCount
    + (h.autoClassifiableGenreCount ?? 0)
})

const loudnessPct = computed(() => {
  const t = loudnessTask.value
  if (!t || t.total <= 0) return 0
  return Math.min(100, Math.round((t.current / t.total) * 100))
})
const loudnessPendingCount = computed(() => {
  const t = loudnessTask.value
  if (!t || t.total <= 0) return 0
  return Math.max(0, t.total - t.current)
})

const acousticPct = computed(() => {
  const m = acousticModel.value
  if (!m || m.totalCatalogTracks <= 0) return m?.indexedTrackCount ? 100 : 0
  return Math.min(100, Math.round((m.indexedTrackCount / m.totalCatalogTracks) * 100))
})
const acousticPendingCount = computed(() => acousticModel.value?.pendingTrackCount ?? 0)

const artworkPct = computed<number | null>(() => {
  const h = props.health
  if (!h || h.artworkTotalBindings <= 0) return null
  return Math.min(100, Math.round(((h.artworkTotalBindings - h.artworkMissingCount) / h.artworkTotalBindings) * 100))
})

const lyricsPct = computed<number | null>(() => {
  const h = props.health
  if (!h) return null
  const totalVocal = h.lyricsFilledCount + h.missingLyricsCount + (h.lyricsUncheckedCount ?? 0)
  if (totalVocal <= 0) return null
  return Math.min(100, Math.round((h.lyricsFilledCount / totalVocal) * 100))
})

const recognitionSummary = computed(() => props.health?.recognitionSummary)
const recognitionCheckedTotal = computed(() => {
  const s = recognitionSummary.value
  if (!s) return 0
  if (typeof s.activeCheckedTotal === 'number') return s.activeCheckedTotal
  return s.exactEdition + s.releaseGroup + s.localCurated + s.conflictPending + s.unmatched + s.independentLocal
})
const recognitionExactCount = computed(() => {
  const s = recognitionSummary.value
  if (!s) return 0
  return typeof s.activeExactEdition === 'number' ? s.activeExactEdition : s.exactEdition
})
const recognitionConflictCount = computed(() => {
  const s = recognitionSummary.value
  if (!s) return 0
  return typeof s.activeConflictPending === 'number' ? s.activeConflictPending : s.conflictPending
})
const recognitionDenominator = computed(() => {
  const dirs = props.health?.albumDirs ?? 0
  if (dirs <= 0 && recognitionCheckedTotal.value <= 0) return 0
  return Math.max(dirs, recognitionCheckedTotal.value)
})
const recognitionPct = computed<number | null>(() => {
  const denom = recognitionDenominator.value
  if (denom <= 0) return null
  return Math.min(100, Math.round((recognitionCheckedTotal.value / denom) * 100))
})
const semanticStageNumber = computed(() => {
  const idx = pipelineStageRows.value.findIndex(s => s.id === 'semantic-tagging')
  return idx >= 0 ? idx + 1 : 8
})

const autoPendingStepCount = computed(() => {
  const h = props.health
  let n = 0
  if (autoRulesPendingTotal.value > 0) n += 1
  if ((h?.durationMissingCount ?? 0) > 0) n += 1
  if (h && h.albumDirs > 0 && recognitionCheckedTotal.value < h.albumDirs) n += 1
  if (loudnessPendingCount.value > 0) n += 1
  if (acousticModel.value?.state === 'ready' && acousticPendingCount.value > 0) n += 1
  if ((h?.artworkMissingCount ?? 0) > 0) n += 1
  if ((h?.missingLyricsCount ?? 0) > 0) n += 1
  return n
})

interface ManualActionCard {
  id: string
  group: 'nas-write' | 'human-review'
  kicker: string
  title: string
  countText: string
  description: string
  tone: 'alert' | 'warn'
  primaryLabel: string
  secondaryLabel?: string
  busy?: boolean
  onPrimary: () => void
  onSecondary?: () => void
}

const manualActionCards = computed<ManualActionCard[]>(() => {
  if (!props.health) return []
  const h = {
    ...props.health,
    standaloneWholeDiscCount: bucketCount('standalone-whole-disc'),
    uncuedWholeDiscCount: bucketCount('uncued-whole-disc'),
    sacdIsoPendingExtractCount: Math.max(0,(props.health.sacdIsoPendingExtractCount??0) - (reviewCount.value.get('sacd-iso-masters')??0)),
    overlappingRootsCount: bucketCount('overlapping-roots'),
    rejectedFilesCount: bucketCount('rejected-files'),
    genericTrackDirsCount: bucketCount('generic-track-names'),
    artworkMissingCount: bucketCount('missing-artwork'),
    artworkLowResCount: bucketCount('low-res-artwork'),
    artworkNonSquareCount: bucketCount('non-square-artwork'),
    missingLyricsCount: bucketCount('missing-lyrics'),
  }
  const list: ManualActionCard[] = []

  // A. 写入 NAS 文件（必须人工确认）
  if (h.standaloneWholeDiscCount > 0 || wholeDiscUnmarked.value > 0) {
    const splitRunning = props.cueSplitJob?.state === 'running'
    const parts: string[] = []
    if (h.standaloneWholeDiscCount > 0) parts.push(`${h.standaloneWholeDiscCount} 张纯整轨待分轨`)
    if (wholeDiscUnmarked.value > 0) parts.push(`${wholeDiscUnmarked.value} 张已分轨待标母带`)
    list.push({
      id: 'whole-disc-split',
      group: 'nas-write',
      kicker: 'NAS 无损切分 · 保留原母带',
      title: '整轨 CUE 无损分轨与母带归类',
      countText: parts.join(' · '),
      description: 'WAV 直切绝不转 FLAC，原整轨永久保留给录音模块使用，确认后才会写入新分轨文件。',
      tone: 'warn',
      primaryLabel: splitRunning
        ? `暂停分轨 (${props.cueSplitJob!.processedDiscs}/${props.cueSplitJob!.totalDiscs})`
        : h.standaloneWholeDiscCount > 0
          ? `一键无损分轨 (${h.standaloneWholeDiscCount})`
          : `预览并归类母带 (${wholeDiscUnmarked.value})`,
      secondaryLabel: '查看明细',
      onPrimary: () => {
        if (splitRunning) emit('stop-cue-split-batch')
        else if (h.standaloneWholeDiscCount > 0) emit('start-cue-split-batch')
        else emit('open-preview', 'mark-whole-disc-masters')
      },
      onSecondary: () => openBucketAndScroll(h.standaloneWholeDiscCount > 0 ? 'standalone-whole-disc' : 'whole-disc-with-splits'),
    })
  }

  if (h.uncuedWholeDiscCount > 0) {
    list.push({
      id: 'uncued-whole-disc',
      group: 'nas-write',
      kicker: 'NAS 无损切分 · 需确认切点',
      title: '无 CUE 整轨智能切分',
      countText: `${h.uncuedWholeDiscCount} 张待确认`,
      description: '没有 .cue 文件的大体积整轨，需结合官方曲目表与静音谷底逐张确认切点后再写入分轨。',
      tone: 'warn',
      primaryLabel: `逐张核对切点 (${h.uncuedWholeDiscCount})`,
      onPrimary: () => openBucketAndScroll('uncued-whole-disc'),
    })
  }

  if ((h.sacdIsoPendingExtractCount ?? 0) > 0) {
    const running = props.sacdExtractJob?.state === 'running'
    const pending = h.sacdIsoPendingExtractCount ?? 0
    list.push({
      id: 'sacd-extract',
      group: 'nas-write',
      kicker: 'NAS 母盘解包 · 保留 .iso',
      title: 'SACD .iso 母盘解包为 2.0 DSF',
      countText: `${pending} 张待解包`,
      description: props.sacdExtractAvailable
        ? '保留原 .iso 母盘绝不删除，确认后提取 2.0 立体声 .dsf 供高解析播放。'
        : '尚未配置 sacd_extract 可执行文件，配置后即可一键无损提取 2.0 DSF。',
      tone: 'warn',
      primaryLabel: running
        ? `暂停解包 (${props.sacdExtractJob!.processedMasters}/${props.sacdExtractJob!.totalMasters})`
        : props.sacdExtractAvailable
          ? `一键解包 DSF (${pending})`
          : '配置 sacd_extract',
      secondaryLabel: '查看母盘清单',
      onPrimary: () => {
        if (running) emit('stop-sacd-extract')
        else if (props.sacdExtractAvailable) emit('start-sacd-extract')
        else emit('pick-sacd-extract-binary')
      },
      onSecondary: () => openBucketAndScroll('sacd-iso-masters'),
    })
  }

  // B. 机器拿不准 / 源文件异常（需人眼拍板）
  if (recognitionConflictCount.value > 0) {
    const conflicts = recognitionConflictCount.value
    list.push({
      id: 'release-conflicts',
      group: 'human-review',
      kicker: '发行版次冲突 · 仅写私有库',
      title: '多版本 / 实体版次待确认',
      countText: `${conflicts} 张待确认`,
      description: '存在地区、压盘年份、多发行组或分组待核冲突，系统已自动保守挂起并保留本地播放；点击逐张选择即可。',
      tone: 'warn',
      primaryLabel: `逐张对比确认 (${conflicts})`,
      onPrimary: () => openRecognitionPanel('conflict_pending'),
    })
  }

  if (h.overlappingRootsCount > 0) {
    list.push({
      id: 'overlapping-roots',
      group: 'human-review',
      kicker: '目录结构异常',
      title: '重复嵌套的音乐库根目录',
      countText: `${h.overlappingRootsCount} 个子根 · ${h.overlappingDuplicateTracks.toLocaleString()} 首重复登记`,
      description: '子目录与父目录被重复添加，仅移除重复登记记录，绝不删除磁盘音频。',
      tone: 'alert',
      primaryLabel: '查看并移除重复登记',
      onPrimary: () => openBucketAndScroll('overlapping-roots'),
    })
  }

  if (h.rejectedFilesCount > 0) {
    const topReasons = Object.entries(h.rejectedByReason).slice(0, 2).map(([k, v]) => `${k}: ${v}`).join(' · ')
    list.push({
      id: 'rejected-files',
      group: 'human-review',
      kicker: '源文件异常诊断',
      title: '扫描被拒 / 标签损坏文件',
      countText: `${h.rejectedFilesCount} 个文件`,
      description: topReasons ? `主要原因：${topReasons}。可在明细中定位原文件核查。` : '个别文件解析失败或缺少关键标签，点击核查原文件。',
      tone: 'warn',
      primaryLabel: `查看异常清单 (${h.rejectedFilesCount})`,
      onPrimary: () => openBucketAndScroll('rejected-files'),
    })
  }

  if (h.genericTrackDirsCount > 0) {
    list.push({
      id: 'generic-track-names',
      group: 'human-review',
      kicker: '曲目名缺失',
      title: '无名音轨对齐 (Track 01)',
      countText: `${h.genericTrackDirsCount} 张专辑`,
      description: '文件只命名为 Track 01 / 01.wav，需在线检索官方专辑曲目表并按时长核对对齐。',
      tone: 'warn',
      primaryLabel: `对齐曲目表 (${h.genericTrackDirsCount})`,
      onPrimary: () => openBucketAndScroll('generic-track-names'),
    })
  }

  if (h.artworkMissingCount > 0 || h.artworkLowResCount > 0 || h.artworkNonSquareCount > 0) {
    const artRunning = props.artworkBatchJob?.state === 'running'
    const counts: string[] = []
    if (h.artworkMissingCount > 0) counts.push(`缺图 ${h.artworkMissingCount}`)
    if (h.artworkLowResCount > 0) counts.push(`糊图 ${h.artworkLowResCount}`)
    if (h.artworkNonSquareCount > 0) counts.push(`非方图 ${h.artworkNonSquareCount}`)
    list.push({
      id: 'manual-artwork',
      group: 'human-review',
      kicker: '视觉封面 · 支持网页找冷门图',
      title: '专辑封面补齐与手动选图',
      countText: counts.join(' · '),
      description: '自动高置信验真未命中的绝版/冷门专辑，支持单张选图、豆瓣/Bing 网页搜图与直接拖图粘贴。',
      tone: h.artworkMissingCount > 0 ? 'alert' : 'warn',
      primaryLabel: artRunning
        ? `补齐中 (${props.artworkBatchJob!.processedAlbums}/${props.artworkBatchJob!.totalAlbums})`
        : h.artworkMissingCount > 0
          ? '手动选图 / 网页搜图'
          : '查看低清与非方图',
      secondaryLabel: !artRunning && h.artworkMissingCount > 0 ? '再跑一次高置信自动补图' : undefined,
      onPrimary: () => openBucketAndScroll(h.artworkMissingCount > 0 ? 'missing-artwork' : h.artworkLowResCount > 0 ? 'low-res-artwork' : 'non-square-artwork'),
      onSecondary: !artRunning && h.artworkMissingCount > 0 ? () => emit('start-artwork-batch', 'missing-artwork') : undefined,
    })
  }

  if (h.missingLyricsCount > 0) {
    const lrcRunning = props.lyricsBatchJob?.state === 'running'
    list.push({
      id: 'manual-lyrics',
      group: 'human-review',
      kicker: '时间轴歌词 · 不覆盖 NAS .lrc',
      title: '人声缺词单曲核对',
      countText: `${h.missingLyricsCount.toLocaleString()} 首待补`,
      description: `已发现 ${h.lyricsFilledCount.toLocaleString()} 首有歌词线索。内嵌标记不保证有时间轴，待核对曲目不自动搜词。`,
      tone: 'warn',
      primaryLabel: lrcRunning
        ? `补词中 (${props.lyricsBatchJob!.processedTracks}/${props.lyricsBatchJob!.totalTracks})`
        : '查看缺词并单曲检索',
      secondaryLabel: !lrcRunning ? '批量补齐同步歌词' : undefined,
      onPrimary: () => openBucketAndScroll('missing-lyrics'),
      onSecondary: !lrcRunning ? () => emit('start-lyrics-batch') : undefined,
    })
  }

  return list
})

const nasWriteActions = computed(() => manualActionCards.value.filter(c => c.group === 'nas-write'))
const humanReviewActions = computed(() => manualActionCards.value.filter(c => c.group === 'human-review'))

const overallBanner = computed(() => {
  const h = props.health
  const totalTracks = h?.effectivePlayableTracks ?? 0
  if (isScanningNow.value) {
    return {
      tone: 'is-running',
      badge: '正在扫描新歌',
      title: '正在对本地曲库执行增量扫描…',
      subtitle: '扫描结束后，媒体处理中心会在空闲时核对新增和变更的曲目。',
    }
  }
  if (isPipelineRunning.value) {
    const done = autoPipeline.value?.completedStages ?? 0
    const skipped = autoPipeline.value?.stages.filter(s => s.state === 'skipped').length ?? 0
    const settled = done + skipped
    const total = autoPipeline.value?.totalStages ?? 8
    const currentIdx = autoPipeline.value?.stages.findIndex(s => s.id === autoPipeline.value?.currentStageId) ?? -1
    const currentStage = currentIdx >= 0 ? autoPipeline.value?.stages[currentIdx] : undefined
    const yielding = Boolean(bgSnapshot.value?.yieldingReason)
    const recLive = autoPipeline.value?.currentStageId === 'release-recognition' && releaseRecognitionTask.value?.state === 'running'
      ? releaseRecognitionTask.value.detail
      : ''
    const subtitleDetail = recLive
      ? `实时进度：${recLive}（已完成 ${done} · 跳过 ${skipped} / 共 ${total} 步，断点自动保存）`
      : currentStage?.detail && currentStage.detail !== '正在处理本批曲目'
        ? `${currentStage.detail}（已完成 ${done} · 跳过 ${skipped} / 共 ${total} 步）`
        : `1A 空闲自动续批存量与新歌，2B 高置信精确版写入 Mousa 私有库且全量可撤回（已过 ${settled}/${total} 步）。`
    return {
      tone: 'is-running',
      badge: yielding
        ? '播放/测量优先 · 已让路'
        : currentIdx >= 0
          ? `自动整理运行中 · 第 ${currentIdx + 1}/${total} 步`
          : `自动整理运行中 (${settled}/${total})`,
      title: yielding ? '正在播放或声学测量，重任务已自动让路' : (autoPipeline.value?.summary || '正在静默执行 8 步后台自动流水线…'),
      subtitle: yielding
        ? '当前断点已保存，播放或测量结束后自动接续（已完成 ' + done + '/' + total + ' · 跳过 ' + skipped + '）。'
        : subtitleDetail,
    }
  }
  if (autoPipeline.value?.userPaused) {
    return {
      tone: 'is-warn',
      badge: '已手动暂停',
      title: '后台自动整理已手动暂停（断点已保留）',
      subtitle: '播放结束或重启不会自行恢复，点击「恢复自动整理」即可从断点接续。',
    }
  }
  if (isPipelineArmed.value) {
    return {
      tone: 'is-running',
      badge: '等待处理',
      title: autoPipeline.value?.summary || '正在核对本批扫描',
      subtitle: '后台会自动继续，可随时离开当前页面。',
    }
  }
  if (!h) {
    return {
      tone: 'is-idle',
      badge: '读取中',
      title: '正在检测本地音乐库处理状态…',
      subtitle: '将汇总曲目入库、时长、响度、声学索引、封面与歌词的完整进度。',
    }
  }
  const recent = autoPipeline.value
  const unresolved = h.lyricsUncheckedCount ?? 0
  const status = [unresolved ? `${unresolved.toLocaleString()} 首歌词待核对` : '',
    manualActionCards.value.length ? `${manualActionCards.value.length} 类事项待确认` : '',
    autoPendingStepCount.value ? `${autoPendingStepCount.value} 项可继续处理` : ''].filter(Boolean).join(' · ')
  if (recent && ['error','stopped','completed'].includes(recent.state)) {
    return {
      tone: recent.state === 'error' ? 'is-alert' : status || recent.state === 'stopped' ? 'is-warn' : 'is-idle',
      badge: recent.state === 'error' ? '上批有异常' : recent.state === 'stopped' ? '上批已停止' : '上批已结束',
      title: recent.summary,
      subtitle: status || '各步骤的处理结果和跳过原因见下方。'
    }
  }
  if (unresolved && !manualActionCards.value.length && !autoPendingStepCount.value) {
    return { tone:'is-idle', badge:'待核对', title:status, subtitle:'已有歌词保留原样，未核实的曲目不计为缺词。' }
  }
  if (manualActionCards.value.length === 0 && autoPendingStepCount.value === 0) {
    return {
      tone: 'is-good',
      badge: '当前无待办',
      title: '本轮检查未发现待处理项',
      subtitle: `共 ${totalTracks.toLocaleString()} 首有效曲目（${h.albumDirs.toLocaleString()} 张专辑）· 处理记录见下方。`,
    }
  }
  const parts: string[] = []
  if (autoPendingStepCount.value > 0) parts.push(`${autoPendingStepCount.value} 项后台自动步骤可一键补齐`)
  if (manualActionCards.value.length > 0) parts.push(`${manualActionCards.value.length} 项需要你确认或手动核对`)
  return {
    tone: manualActionCards.value.some(c => c.tone === 'alert') ? 'is-alert' : 'is-warn',
    badge: manualActionCards.value.length > 0 ? `待处理 ${manualActionCards.value.length} 项` : `待自动补齐 ${autoPendingStepCount.value} 项`,
    title: parts.join(' · '),
    subtitle: `当前共 ${totalTracks.toLocaleString()} 首有效曲目。需要立即检查新加入的音乐时，可点「扫描新歌」。`,
  }
})

const pipelineStageRows = computed(() => {
  const h = props.health
  const stages = autoPipeline.value?.stages ?? []
  const byId = new Map(stages.map(s => [s.id, s]))
  const liveState = (id: string, isDone: boolean, pendingText: string, doneText: string) => {
    const s = byId.get(id as any)
    if (autoPipeline.value && autoPipeline.value.state !== 'idle' && s) {
      return { state: s.state, detail: s.detail || '本批尚未执行' }
    }
    if (!h || (id === 'loudness-scan' && !loudnessTask.value?.total)) return { state: 'pending' as const, detail: '等待检查' }
    if (id === 'acoustic-index' && acousticModel.value?.state !== 'ready') return { state: 'skipped' as const, detail: '声学模型未就绪' }
    return isDone
      ? { state: 'completed' as const, detail: doneText }
      : { state: 'pending' as const, detail: pendingText }
  }

  return [
    {
      id: 'rules-normalize',
      step: '01',
      label: '基础标签与流派规整',
      scope: '纯覆盖层 · 可撤回',
      ...liveState(
        'rules-normalize',
        autoRulesPendingTotal.value === 0,
        `待规整 ${autoRulesPendingTotal.value.toLocaleString()} 项（乱码 / 艺人 / 缺失标签 / 版本 / 本地流派）`,
        '未发现待规整的标签和流派',
      ),
    },
    {
      id: 'duration-scan',
      step: '02',
      label: '精确时长与采样率扫头',
      scope: '64KB 只读 + MP4 索引寻址',
      ...liveState(
        'duration-scan',
        durationPct.value !== null && (h?.durationMissingCount ?? 0) === 0 && durationUnresolvedCount.value === 0,
        durationPct.value === null
          ? '时长覆盖率未统计'
          : (h?.durationMissingCount ?? 0) > 0
            ? `待补扫 ${(h?.durationMissingCount ?? 0).toLocaleString()} 首${durationUnresolvedCount.value > 0 ? ` · 无法读头 ${durationUnresolvedCount.value.toLocaleString()} 首` : ''}（当前 ${durationPct.value}%）`
            : `待补 0 首 · 另有 ${durationUnresolvedCount.value.toLocaleString()} 首无法读头待核查（有效 ${durationPct.value}%）`,
        `全库时长已就绪 (${durationPct.value ?? 0}%)`,
      ),
    },
    {
      id: 'release-recognition',
      step: '03',
      label: '整张发行识别',
      scope: 'CUE / 日志 / 多源 · 私有库',
      ...liveState(
        'release-recognition',
        !!h && recognitionDenominator.value > 0 && recognitionCheckedTotal.value >= recognitionDenominator.value && (recognitionSummary.value?.retryPending ?? 0) === 0,
        recognitionSummary.value
          ? `已核验 ${recognitionCheckedTotal.value.toLocaleString()} 单元 · 精确版 ${recognitionExactCount.value} · 待确认 ${recognitionConflictCount.value}${recognitionSummary.value.retryPending ? ` · 待重试 ${recognitionSummary.value.retryPending}` : ''}`
          : '空闲时自动核对 CUE、抓轨日志与多源发行版次',
        `已覆盖 ${recognitionCheckedTotal.value.toLocaleString()} 单元（精确版 ${recognitionExactCount.value} · 待确认 ${recognitionConflictCount.value}）`,
      ),
    },
    {
      id: 'loudness-scan',
      step: '04',
      label: '响度分析 (EBU R128)',
      scope: '只读 · 私有库',
      ...liveState(
        'loudness-scan',
        loudnessPendingCount.value === 0,
        `待分析 ${loudnessPendingCount.value.toLocaleString()} 首（当前 ${loudnessPct.value}%）`,
        `已核对当前响度记录 (${loudnessPct.value}%)`,
      ),
    },
    {
      id: 'acoustic-index',
      step: '05',
      label: '声学向量与 9×55 流派索引',
      scope: 'CoreML ANE · 仅算新歌',
      ...liveState(
        'acoustic-index',
        acousticModel.value?.state === 'ready' && acousticPendingCount.value === 0,
        acousticModel.value?.state !== 'ready'
          ? '尚未安装 CLAP FP16 模型包（可在下方展开同步）'
          : `待增量索引 ${acousticPendingCount.value.toLocaleString()} 首（已覆 ${(acousticModel.value?.indexedTrackCount ?? 0).toLocaleString()} 首）`,
        `全库 ${(acousticModel.value?.indexedTrackCount ?? 0).toLocaleString()} 首已完成声学建模`,
      ),
    },
    {
      id: 'artwork-batch',
      step: '06',
      label: '高置信专辑封面补齐',
      scope: '五重验真 · 仅存私有库',
      ...liveState(
        'artwork-batch',
        artworkPct.value !== null && (h?.artworkMissingCount ?? 0) === 0,
        artworkPct.value === null
          ? '封面覆盖率未统计（待建立封面绑定）'
          : `待自动验真 ${(h?.artworkMissingCount ?? 0).toLocaleString()} 张缺图（覆盖率 ${artworkPct.value}%）`,
        `封面缺图已清零 (${artworkPct.value ?? 0}%)`,
      ),
    },
    {
      id: 'lyrics-batch',
      step: '07',
      label: '高置信同步歌词补齐',
      scope: '五路多源 · 仅存私有库',
      ...liveState(
        'lyrics-batch',
        lyricsPct.value !== null && !!h && !h.missingLyricsCount && !h.lyricsUncheckedCount,
        lyricsPct.value === null
          ? '歌词覆盖率未统计'
          : `待检索 ${(h?.missingLyricsCount ?? 0).toLocaleString()} 首，待核对 ${(h?.lyricsUncheckedCount ?? 0).toLocaleString()} 首（线索覆盖率 ${lyricsPct.value}%）`,
        `已核对曲目均有歌词线索 (${lyricsPct.value ?? 0}%)`,
      ),
    },
    {
      id: 'semantic-tagging',
      step: '08',
      label: '声学语义标签同步（CLAP 盘活）',
      scope: '零解码 · 反哺频道与私藏',
      ...liveState(
        'semantic-tagging',
        acousticModel.value?.state === 'ready' && acousticPendingCount.value === 0,
        '新歌算完声学向量后自动同步场景/乐器/氛围标签',
        '语义标签已与最新声学向量同步',
      ),
    },
  ]
})

function pipelineStageBadge(state: string): string {
  switch (state) {
    case 'running': return '处理中…'
    case 'completed': return '已完成 ✓'
    case 'skipped': return '已跳过'
    case 'stopped': return '已停止'
    case 'error': return '异常'
    default: return '待处理'
  }
}

async function startOrStopAutoPipeline(): Promise<void> {
  if (!props.backgroundEngines) return
  if (isPipelineRunning.value || isPipelineArmed.value) {
    await props.backgroundEngines.controlAutoPipeline('stop')
  } else {
    await props.backgroundEngines.controlAutoPipeline('start')
  }
}

watch(isPipelineRunning, (running, wasRunning) => {
  if (wasRunning && !running && !props.quickMode) {
    emit('refresh')
  }
})

onMounted(() => {
  if (props.quickMode) return
  if (!props.health && !props.healthLoading) {
    emit('refresh')
  }
  void props.backgroundEngines?.refresh(true)
})
</script>

<template>
  <section ref="topRef" class="view gov-view" :class="{ 'quick-correction': quickMode }" :aria-labelledby="quickMode ? undefined : 'gov-heading'">
    <template v-if="!quickMode">
    <nav class="manual-tabs" aria-label="媒体处理工作区">
      <button type="button" class="gov-btn-subtle" :aria-pressed="activeWorkspace==='governance'" @click="activeWorkspace='governance'">媒体处理总控台</button>
      <button type="button" class="gov-btn-subtle" :aria-pressed="activeWorkspace==='ingest'" @click="activeWorkspace='ingest'">新歌入库</button>
    </nav>
    <IngestWorkbench v-if="activeWorkspace==='ingest'"/>
    <template v-else>
        <details v-if="corrections?.state.value.hidden?.length">
          <summary>已隐藏曲目（{{ corrections.state.value.hidden.length }}）</summary>
          <div v-for="[id,name] in corrections.state.value.hidden" :key="id">{{ name }}
            <button type="button" class="gov-btn-subtle" @click="corrections.perform({action:'unhide',trackId:id})">恢复显示</button>
          </div>
        </details>
    <!-- 顶栏导航 -->
    <div class="gov-topbar">
      <button type="button" class="hub-back-pill" @click="emit('back')">
        <SidebarIcon name="chevron-left" :size="13" />
        <span>目录管理</span>
      </button>
      <div class="gov-topbar-actions">
        <button
          type="button"
          class="gov-btn-primary"
          :disabled="isScanningNow"
          @click="emit('rescan-library')"
        >
          <span>{{ isScanningNow ? '扫描新歌中…' : '扫描新歌' }}</span>
        </button>
        <button
          v-if="backgroundEngines"
          type="button"
          :class="isPipelineRunning || isPipelineArmed ? 'gov-btn-subtle' : 'gov-btn-primary'"
          :disabled="backgroundEngines.busy.value"
          @click="startOrStopAutoPipeline"
        >
          <span>{{ isPipelineRunning || isPipelineArmed ? '暂停自动整理' : autoPipeline?.userPaused ? '恢复自动整理' : '启动自动整理' }}</span>
        </button>
        <button type="button" class="gov-btn-ghost" :disabled="snapshotSyncBusy" @click="snapshotModalOpen = true">
          <span>双机同步</span>
        </button>
        <button type="button" class="gov-btn-ghost" :disabled="healthLoading" @click="emit('refresh'); backgroundEngines?.refresh()">
          <SidebarIcon name="refresh" :size="14" />
          <span>{{ healthLoading ? '检测中…' : '刷新状态' }}</span>
        </button>
      </div>
    </div>

    <!-- 反馈横幅 -->
    <p v-if="healthError" class="gov-banner is-error" role="alert">{{ healthError }}</p>
    <p v-if="actionError" class="gov-banner is-error" role="alert">{{ actionError }}</p>
    <p v-if="actionNotice" class="gov-banner is-success" role="status">{{ actionNotice }}</p>
    <p v-if="backgroundEngines?.notice.value" class="gov-banner is-success" role="status">{{ backgroundEngines.notice.value }}</p>
    <p v-if="backgroundEngines?.error.value" class="gov-banner is-error" role="alert">{{ backgroundEngines.error.value }}</p>

    <!-- ═══════════════════════════════════════════════════════════════ -->
    <!-- 第一段：顶部一句话总览 + 5 项全库覆盖率仪表条（3 秒看清全库状态） -->
    <!-- ═══════════════════════════════════════════════════════════════ -->
    <header class="mpc-overview" :class="overallBanner.tone">
      <div class="mpc-overview-top">
        <div class="gov-score-wrap">
          <div
            class="gov-score-ring"
            :class="scoreTone"
            :style="{ '--gov-score-deg': `${Math.round(((health?.healthScore ?? 0) / 100) * 360)}deg` }"
          >
            <div class="gov-score-inner">
              <strong>{{ health?.healthScore ?? '--' }}</strong>
              <span>健康分</span>
            </div>
          </div>
        </div>

        <div class="mpc-overview-copy">
          <div class="mpc-title-row">
            <h2 id="gov-heading">媒体处理中心</h2>
            <span class="mpc-status-pill" :class="overallBanner.tone">{{ overallBanner.badge }}</span>
            <span class="gov-guard-pill">WAV 原格式保护 · 自动流程绝不改写 NAS 原文件</span>
            <span v-if="health?.suppressedTracksCount" class="gov-guard-pill">
              已隔离/隐藏 {{ health.suppressedTracksCount.toLocaleString() }} 条（封存可核验 · 不参与改写）
            </span>
          </div>
          <p class="mpc-verdict">{{ overallBanner.title }}</p>
          <p class="mpc-subcopy">{{ overallBanner.subtitle }}</p>
          <div v-if="formatEntries.length" class="gov-format-strip">
            <span v-for="[fmt, cnt] in formatEntries" :key="fmt" class="gov-format-pill" :class="{ 'is-wav': fmt === 'WAV' }">
              <strong>{{ fmt }}</strong>
              <span>{{ cnt.toLocaleString() }}</span>
            </span>
          </div>
        </div>
      </div>

      <!-- 6 项全库处理覆盖率条 -->
      <div v-if="health" class="mpc-coverage-grid" aria-label="全库 6 项处理覆盖率">
        <div class="mpc-cov-item">
          <div class="mpc-cov-head">
            <span>① 曲目与标签规则</span>
            <strong :class="autoRulesPendingTotal === 0 ? 'is-ok' : 'is-warn'">
              {{ autoRulesPendingTotal === 0 ? '100% 已规范' : `待规整 ${autoRulesPendingTotal.toLocaleString()}` }}
            </strong>
          </div>
          <div class="mpc-cov-bar">
            <div
              class="mpc-cov-fill"
              :class="autoRulesPendingTotal === 0 ? 'is-ok' : 'is-warn'"
              :style="{ width: `${autoRulesPendingTotal === 0 ? 100 : Math.max(12, 100 - Math.min(88, Math.round((autoRulesPendingTotal / Math.max(1, health.effectivePlayableTracks)) * 100)))}%` }"
            ></div>
          </div>
          <small>{{ health.effectivePlayableTracks.toLocaleString() }} 首在用曲目 · {{ health.albumDirs.toLocaleString() }} 张专辑</small>
        </div>

        <div class="mpc-cov-item">
          <div class="mpc-cov-head">
            <span>② 精确时长扫头</span>
            <strong :class="durationPct !== null && health.durationMissingCount === 0 && durationUnresolvedCount === 0 ? 'is-ok' : 'is-warn'">
              {{ durationPct === null ? '未统计' : `${durationPct}%` }}
            </strong>
          </div>
          <div class="mpc-cov-bar">
            <div class="mpc-cov-fill" :class="durationPct !== null && health.durationMissingCount === 0 && durationUnresolvedCount === 0 ? 'is-ok' : 'is-running'" :style="{ width: `${durationPct ?? 0}%` }"></div>
          </div>
          <small>
            {{ durationPct === null
              ? '尚无时长统计'
              : health.durationMissingCount === 0 && durationUnresolvedCount === 0
                ? '全部已就绪'
                : health.durationMissingCount > 0
                  ? `待补 ${health.durationMissingCount.toLocaleString()} 首${durationUnresolvedCount > 0 ? ` · 无法读头 ${durationUnresolvedCount.toLocaleString()} 首` : ''}`
                  : `另有 ${durationUnresolvedCount.toLocaleString()} 首无法读头（待核查）` }}
          </small>
        </div>

        <div class="mpc-cov-item is-clickable" @click="openRecognitionPanel(recognitionConflictCount > 0 ? 'conflict_pending' : 'all')">
          <div class="mpc-cov-head">
            <span>③ 整专发行识别</span>
            <strong :class="releaseRecognitionTask?.state === 'running' ? 'is-ok' : recognitionPct === null ? 'is-warn' : recognitionConflictCount > 0 || recognitionExactCount === 0 ? 'is-warn' : 'is-ok'">
              {{ releaseRecognitionTask?.state === 'running'
                ? `运行中 · ${recognitionPct ?? 0}% · 精确 ${recognitionExactCount.toLocaleString()}`
                : recognitionPct === null ? '未统计' : `已查 ${recognitionPct}% · 精确 ${recognitionExactCount.toLocaleString()}` }}
            </strong>
          </div>
          <div class="mpc-cov-bar">
            <div class="mpc-cov-fill" :class="releaseRecognitionTask?.state === 'running' ? 'is-running' : recognitionConflictCount > 0 ? 'is-warn' : recognitionExactCount > 0 ? 'is-ok' : 'is-running'" :style="{ width: `${recognitionPct ?? 0}%` }"></div>
          </div>
          <small v-if="releaseRecognitionTask?.state === 'running' && releaseRecognitionTask.detail">
            正在核验：{{ releaseRecognitionTask.detail }} · 库内已核 {{ recognitionCheckedTotal.toLocaleString() }}/{{ recognitionDenominator.toLocaleString() }} 单元
          </small>
          <small v-else>
            已核验 {{ recognitionCheckedTotal.toLocaleString() }}/{{ recognitionDenominator.toLocaleString() }} 单元（{{ (health.albumDirs ?? 0).toLocaleString() }} 目录）· 精确版 {{ recognitionExactCount.toLocaleString() }} · 发行组 {{ (recognitionSummary?.releaseGroup ?? 0).toLocaleString() }} · 待确认 {{ recognitionConflictCount.toLocaleString() }} · 未收录 {{ (recognitionSummary?.unmatched ?? 0).toLocaleString() }}<template v-if="recognitionSummary?.retryPending"> · 待重试 {{ recognitionSummary.retryPending }}</template><template v-if="recognitionSummary?.archivedOrHiddenCount"> · 已隐藏历史 {{ recognitionSummary.archivedOrHiddenCount }}</template>
          </small>
        </div>

        <div class="mpc-cov-item">
          <div class="mpc-cov-head">
            <span>④ 响度分析 EBU R128</span>
            <strong :class="loudnessTask?.total && loudnessPendingCount === 0 ? 'is-ok' : 'is-warn'">{{ loudnessTask?.total ? loudnessPct + '%' : '待检查' }}</strong>
          </div>
          <div class="mpc-cov-bar">
            <div class="mpc-cov-fill" :class="loudnessTask?.total && loudnessPendingCount === 0 ? 'is-ok' : 'is-running'" :style="{ width: `${loudnessPct}%` }"></div>
          </div>
          <small>{{ !loudnessTask?.total ? '尚无分析记录' : loudnessPendingCount === 0 ? `已记录 ${loudnessTask.current.toLocaleString()} 首` : `待分析 ${loudnessPendingCount.toLocaleString()} 首` }}</small>
        </div>

        <div class="mpc-cov-item">
          <div class="mpc-cov-head">
            <span>⑤ 声学向量与流派</span>
            <strong :class="acousticModel?.state === 'ready' && acousticPendingCount === 0 ? 'is-ok' : 'is-warn'">
              {{ acousticModel?.state === 'ready' ? `${acousticPct}%` : '未装模型' }}
            </strong>
          </div>
          <div class="mpc-cov-bar">
            <div class="mpc-cov-fill" :class="acousticModel?.state === 'ready' && acousticPendingCount === 0 ? 'is-ok' : 'is-running'" :style="{ width: `${acousticModel?.state === 'ready' ? acousticPct : 0}%` }"></div>
          </div>
          <small>
            {{ acousticModel?.state !== 'ready'
              ? '展开下方算力中心同步模型'
              : acousticPendingCount === 0
                ? `已索引 ${(acousticModel?.indexedTrackCount ?? 0).toLocaleString()} 首`
                : `待增量索引 ${acousticPendingCount.toLocaleString()} 首` }}
          </small>
        </div>

        <div class="mpc-cov-item">
          <div class="mpc-cov-head">
            <span>⑥ 封面与歌词</span>
            <strong :class="artworkPct !== null && lyricsPct !== null && health.artworkMissingCount === 0 && health.missingLyricsCount === 0 && !health.lyricsUncheckedCount ? 'is-ok' : 'is-warn'">
              图 {{ artworkPct === null ? '未统计' : `${artworkPct}%` }} · 词 {{ lyricsPct === null ? '未统计' : `${lyricsPct}%` }}
            </strong>
          </div>
          <div class="mpc-cov-bar">
            <div class="mpc-cov-fill" :class="artworkPct !== null && lyricsPct !== null && health.artworkMissingCount === 0 && health.missingLyricsCount === 0 && !health.lyricsUncheckedCount ? 'is-ok' : 'is-warn'" :style="{ width: `${artworkPct === null && lyricsPct === null ? 0 : Math.round(((artworkPct ?? 0) + (lyricsPct ?? 0)) / (artworkPct !== null && lyricsPct !== null ? 2 : 1))}%` }"></div>
          </div>
          <small>封面（分母 {{ health.artworkTotalBindings.toLocaleString() }} 张）：缺图 {{ health.artworkMissingCount }} · 歌词（有线索 {{ health.lyricsFilledCount.toLocaleString() }}）：缺词 {{ health.missingLyricsCount.toLocaleString() }} · 待核对 {{ (health.lyricsUncheckedCount ?? 0).toLocaleString() }}</small>
        </div>
      </div>
    </header>

    <!-- ═══════════════════════════════════════════════════════════════ -->
    <!-- 第二段：需要你手动处理的事项（仅展示数量 > 0 的待办，零干扰）     -->
    <!-- ═══════════════════════════════════════════════════════════════ -->
    <section v-if="health" class="mpc-section" aria-label="需要你手动处理的事项">
      <div class="mpc-section-head">
        <div>
          <h3>需要你确认 / 手动处理的事项</h3>
          <p>只有会写入 NAS 文件（整轨分轨 / SACD 解包）或机器拿不准的异常与冷门项才会出现在这里；其他资料在后台按条件补齐。</p>
        </div>
        <span class="gov-count-pill" :class="manualActionCards.length > 0 ? 'is-warn' : 'is-good'">
          {{ manualActionCards.length > 0 ? `${manualActionCards.length} 项待处理` : '暂无手动事项' }}
        </span>
      </div>

      <div v-if="manualActionCards.length === 0" class="mpc-all-clear">
        <strong>✓ 所有需要人工确认的项目均已处理完毕</strong>
        <span>没有待分轨的整轨、没有待解包的 SACD、也没有扫描异常文件。</span>
      </div>

      <template v-else>
        <!-- A. 写入 NAS 文件 -->
        <div v-if="nasWriteActions.length > 0" class="mpc-group-block">
          <h4 class="mpc-group-label">A · 写入 NAS 磁盘文件（必须你确认后执行）</h4>
          <div class="mpc-action-list">
            <article v-for="card in nasWriteActions" :key="card.id" class="mpc-action-row" :class="`is-${card.tone}`">
              <div class="mpc-action-info">
                <div class="mpc-action-meta">
                  <span class="gov-bucket-kicker">{{ card.kicker }}</span>
                  <span class="gov-count-pill" :class="`is-${card.tone}`">{{ card.countText }}</span>
                </div>
                <strong>{{ card.title }}</strong>
                <p>{{ card.description }}</p>
              </div>
              <div class="mpc-action-btns">
                <button type="button" class="gov-btn-primary" @click="card.onPrimary">{{ card.primaryLabel }}</button>
                <button v-if="card.secondaryLabel && card.onSecondary" type="button" class="gov-btn-subtle" @click="card.onSecondary">{{ card.secondaryLabel }}</button>
              </div>
            </article>
          </div>
        </div>

        <!-- B. 异常文件与冷门项 -->
        <div v-if="humanReviewActions.length > 0" class="mpc-group-block">
          <h4 class="mpc-group-label">B · 异常文件与冷门项（机器拿不准，需你拍板）</h4>
          <div class="mpc-action-list">
            <article v-for="card in humanReviewActions" :key="card.id" class="mpc-action-row" :class="`is-${card.tone}`">
              <div class="mpc-action-info">
                <div class="mpc-action-meta">
                  <span class="gov-bucket-kicker">{{ card.kicker }}</span>
                  <span class="gov-count-pill" :class="`is-${card.tone}`">{{ card.countText }}</span>
                </div>
                <strong>{{ card.title }}</strong>
                <p>{{ card.description }}</p>
              </div>
              <div class="mpc-action-btns">
                <button type="button" class="gov-btn-primary" @click="card.onPrimary">{{ card.primaryLabel }}</button>
                <button v-if="card.secondaryLabel && card.onSecondary" type="button" class="gov-btn-subtle" @click="card.onSecondary">{{ card.secondaryLabel }}</button>
              </div>
            </article>
          </div>
        </div>
      </template>
    </section>

    <!-- ═══════════════════════════════════════════════════════════════ -->
    <!-- 第三段：6 步后台自动流水线（只读 / 私有库，扫描新歌后自动串联）   -->
    <!-- ═══════════════════════════════════════════════════════════════ -->
    <section v-if="health" class="mpc-section" aria-label="后台自动处理流水线">
      <div class="mpc-section-head">
        <div>
          <h3>后台资料补齐</h3>
          <p>
            自动发现、添加目录和手动扫描共用以下步骤。自动处理只更新 Mousa 私有库。
            <template v-if="bgSnapshot?.yieldingReason">
              <strong class="mpc-yield-inline"> · 当前正在自动避让</strong>
            </template>
          </p>
        </div>
        <div class="mpc-head-actions">
          <button
            v-if="backgroundEngines"
            type="button"
            :class="isPipelineRunning || isPipelineArmed ? 'gov-btn-subtle' : 'gov-btn-primary'"
            :disabled="backgroundEngines.busy.value"
            @click="startOrStopAutoPipeline"
          >
            {{ isPipelineRunning || isPipelineArmed ? '暂停自动整理' : autoPipeline?.userPaused ? '恢复自动整理' : autoPendingStepCount > 0 ? `启动 8 步自动整理 (${autoPendingStepCount})` : '重新核验全部 8 步' }}
          </button>
        </div>
      </div>

      <ol class="mpc-pipeline-grid">
        <li
          v-for="stage in pipelineStageRows"
          :key="stage.id"
          class="mpc-stage-card"
          :class="[`is-${stage.state}`, { 'is-clickable': stage.id === 'release-recognition' }]"
          @click="stage.id === 'release-recognition' ? openRecognitionPanel('all') : undefined"
        >
          <div class="mpc-stage-top">
            <span class="mpc-stage-num">{{ stage.step }}</span>
            <span class="mpc-stage-scope">{{ stage.scope }}</span>
            <span class="mpc-stage-badge" :class="`is-${stage.state}`">{{ pipelineStageBadge(stage.state) }}</span>
          </div>
          <strong>{{ stage.label }}</strong>
          <p>{{ stage.detail }}</p>
        </li>
      </ol>

      <!-- 内嵌发行识别与冲突拍板抽屉（总控台内直接查看/决策，无需切到第三个顶栏页） -->
      <details
        ref="recognitionSectionRef"
        class="mpc-drawer"
        :open="recognitionDrawerOpen || recognitionConflictCount > 0"
        @toggle="recognitionDrawerOpen = ($event.currentTarget as HTMLDetailsElement).open"
      >
        <summary>
          <span>
            <strong>整张发行识别台账与版次待确认</strong>
            <small>
              已核验 {{ recognitionCheckedTotal.toLocaleString() }} 单元 · 精确版 {{ recognitionExactCount }} · 待确认 {{ recognitionConflictCount }}
              · 含 1A/2B 策略开关与数据源配置
            </small>
          </span>
        </summary>
        <div class="mpc-drawer-body">
          <ReleaseRecognitionWorkbench
            :embedded="true"
            :initial-state-filter="recognitionDrawerFilter"
            :navigation-nonce="recognitionNavNonce"
            @updated="emit('refresh')"
          />
        </div>
      </details>

      <!-- 折叠面板 A：已完成规则与常用维护工具（不平时抢视线） -->
      <details class="mpc-drawer">
        <summary>
          <span><strong>常用维护工具与单步操作</strong><small>艺人别名词典 · 多版本首选 · MusicBrainz 流派增强 · SACD 扫描</small></span>
        </summary>
        <div class="mpc-drawer-body mpc-tools-row">
          <button type="button" class="gov-btn-subtle" @click="openAliasManager">艺人别名词典</button>
          <button type="button" class="gov-btn-subtle" @click="openBucketAndScroll('multi-editions')">
            多版本首选 ({{ health.multiEditionPinnedCount ?? 0 }}/{{ health.multiEditionGroupsCount }})
          </button>
          <button type="button" class="gov-btn-subtle" @click="openBucketAndScroll('unclassified-genre')">
            流派明细（{{ (health.autoClassifiableGenreCount ?? 0).toLocaleString() }} 条建议可保存）
          </button>
          <button
            v-if="onlineGenreEnrichJob?.state !== 'running'"
            type="button"
            class="gov-btn-subtle"
            @click="emit('start-online-genre-enrich')"
          >
            MusicBrainz 流派在线增强
          </button>
          <button v-else type="button" class="gov-btn-subtle" @click="emit('stop-online-genre-enrich')">
            暂停流派增强 ({{ onlineGenreEnrichJob.processedAlbums }}/{{ onlineGenreEnrichJob.totalAlbums }})
          </button>
          <button type="button" class="gov-btn-subtle" :disabled="sacdMastersLoading" @click="emit('scan-sacd-masters')">
            {{ sacdMastersLoading ? '扫描 SACD 中…' : `扫描曲库 SACD .iso (${health.sacdIsoMastersTotal ?? 0})` }}
          </button>
          <button type="button" class="gov-btn-subtle" @click="emit('pick-sacd-extract-binary')">
            {{ sacdExtractAvailable ? 'sacd_extract ✓' : '配置 sacd_extract' }}
          </button>
          <button v-if="health.mojibakePendingCount > 0" type="button" class="gov-btn-subtle" @click="emit('open-preview', 'repair-mojibake')">
            单独预览乱码 ({{ health.mojibakePendingCount }})
          </button>
          <button v-if="health.artistAliasPendingCount > 0" type="button" class="gov-btn-subtle" @click="emit('open-preview', 'normalize-artists')">
            单独预览艺人合并 ({{ health.artistAliasPendingCount }})
          </button>
          <button v-if="health.inferableMissingMetadataCount > 0" type="button" class="gov-btn-subtle" @click="emit('open-preview', 'infer-missing-metadata')">
            单独预览标签补齐 ({{ health.inferableMissingMetadataCount }})
          </button>
        </div>
      </details>

      <!-- 折叠面板 B：完整算力调度、CLAP 双塔模型与 9 引擎独立开关 -->
      <details
        v-if="backgroundEngines?.available.value"
        ref="enginesPanelRef"
        class="mpc-drawer"
        :open="enginesDrawerOpen"
        @toggle="enginesDrawerOpen = ($event.currentTarget as HTMLDetailsElement).open"
      >
        <summary>
          <span>
            <strong>算力核心调度、CLAP 模型与 10 引擎明细</strong>
            <small>
              {{ bgSnapshot?.effectiveWorkers ? `当前生效 ${bgSnapshot.effectiveWorkers} 核` : '调节 CPU 核数' }}
              · {{ acousticModel?.state === 'ready' ? 'CLAP FP16 已就绪' : 'CLAP 模型未安装' }}
              · 支持新 Mac 局域网高速同步
            </small>
          </span>
        </summary>
        <div class="mpc-drawer-body">
          <AcousticEngineSettings
            :snapshot="backgroundEngines.snapshot.value"
            :loading="backgroundEngines.loading.value"
            :busy="backgroundEngines.busy.value"
            :notice="backgroundEngines.notice.value"
            :error="backgroundEngines.error.value"
            @refresh="backgroundEngines.refresh()"
            @control-task="backgroundEngines.controlTask($event.taskId, $event.action)"
            @update-policy="backgroundEngines.updatePolicy($event)"
            @start-download="backgroundEngines.startModelDownload($event)"
            @pick-local-pack="backgroundEngines.pickAndImportModelPack()"
            @sync-lan-peer="backgroundEngines.syncFromLanPeer($event.peerBaseUrl, $event.includeAcousticIndex)"
            @remove-model="backgroundEngines.removeModelPack()"
            @trigger-incremental="backgroundEngines.triggerIncrementalIndex($event)"
            @pick-sacd-extract="backgroundEngines.pickSacdExtractBinary()"
          />
        </div>
      </details>

      <!-- 折叠面板 B2：声学语义标签与智能筛选 -->
      <details class="mpc-drawer" open>
        <summary>
          <span>
            <strong>声学语义标签（CLAP 盘活）</strong>
            <small>零重算释放场景/乐器/氛围标签，已接入后台第 {{ semanticStageNumber }} 步自动同步，反哺 11 大本地频道与今日私藏；支持直接播放与存歌单</small>
          </span>
        </summary>
        <div class="mpc-drawer-body">
          <MusicAnalysisPanel @play-tracks="emit('play-facet-tracks', $event)" />
        </div>
      </details>

      <!-- 折叠面板 C：单张专辑 / 单曲手动纠错（替换错图封面、错词/无同步歌词、修正单曲标签） -->
      <details
        class="mpc-drawer"
        :open="manualLookupOpen"
        @toggle="manualLookupOpen = ($event.currentTarget as HTMLDetailsElement).open"
      >
        <summary>
          <span>
            <strong>单张专辑 / 单曲手动纠错</strong>
            <small>按歌名、艺人或专辑名检索任意曲目，直接替换错图封面、错词或编辑标签（默认只保存到 Mousa）</small>
          </span>
        </summary>
        <div class="mpc-drawer-body">
          <form class="gov-detail-controls" @submit.prevent="runManualLookup">
            <input
              v-model="manualLookupQuery"
              type="search"
              class="gov-search-input"
              placeholder="输入专辑名、歌手或歌名，回车搜索…"
            />
            <button type="submit" class="gov-btn-primary" :disabled="manualLookupLoading || !manualLookupQuery.trim()">
              {{ manualLookupLoading ? '搜索中…' : '搜索曲库' }}
            </button>
          </form>
          <p v-if="manualLookupError" class="gov-card-hint-warn">{{ manualLookupError }}</p>
          <div v-else-if="manualLookupResults.length > 0" class="gov-issue-list" style="margin-top: 12px;">
            <p class="gov-issue-path" style="margin-bottom: 6px;">
              共匹配 {{ manualLookupTotal.toLocaleString() }} 首（展示前 {{ manualLookupResults.length }} 首）· 点击右侧按钮可随时替换错图或纠错歌词
            </p>
            <div v-for="tr in manualLookupResults" :key="tr.trackId" class="gov-issue-row">
              <div class="gov-issue-main">
                <div class="gov-issue-title-line">
                  <span v-if="tr.audioFormat" class="gov-fmt-badge">{{ tr.audioFormat }}</span>
                  <strong class="gov-issue-name">{{ tr.title }}</strong>
                  <span class="gov-dim-badge">{{ tr.artist }}</span>
                  <span v-if="tr.album" class="gov-dim-badge">{{ tr.album }}</span>
                  <span v-if="tr.year" class="gov-dim-badge">{{ tr.year }}</span>
                </div>
                <p class="gov-issue-path">{{ tr.relativePath }}</p>
              </div>
              <div class="gov-issue-actions">
                <button type="button" class="gov-btn-subtle" @click="openManualCoverCorrection(tr)">换封面</button>
                <button type="button" class="gov-btn-subtle" @click="openManualLyricsCorrection(tr)">换歌词</button>
                <button type="button" class="gov-btn-ghost" @click="openManualTagCorrection(tr)">改标签</button>
                <button
                  type="button"
                  class="gov-btn-ghost"
                  @click="emit('reveal-in-finder', { rootId: tr.rootId, relativePath: tr.relativePath })"
                >
                  Finder
                </button>
              </div>
            </div>
          </div>
          <p v-else-if="manualLookupQuery.trim() && !manualLookupLoading" class="gov-issue-path" style="margin-top: 10px;">
            未找到匹配曲目，请尝试更换关键词（支持歌名、艺人名或专辑名）。
          </p>
        </div>
      </details>
    </section>

    <!-- 明细核查工作台 -->
    <section ref="detailPanelRef" class="gov-detail-panel" :class="{ 'is-just-focused': detailPulse }" aria-label="治理明细列表">
      <div class="gov-detail-tabs" role="tablist">
        <button
          v-for="b in bucketOrder"
          :key="b"
          type="button"
          role="tab"
          class="gov-tab-btn"
          :class="{ 'is-active': activeBucket === b }"
          :aria-selected="activeBucket === b"
          @click="emit('select-bucket', b)"
        >
          <span>{{ bucketMeta[b].label }}</span>
          <span class="gov-tab-count">{{ bucketCount(b).toLocaleString() }}</span>
        </button>
      </div>

      <div class="gov-detail-toolbar">
        <div class="gov-detail-hint">
          <strong>{{ bucketMeta[activeBucket].label }}</strong>
          <span>{{ bucketMeta[activeBucket].hint }}</span>
        </div>
        <div class="gov-detail-controls">
          <input
            type="search"
            class="gov-search-input"
            :value="issueQuery"
            placeholder="按路径、艺人、专辑或原因筛选…"
            @input="emit('search-issues', ($event.target as HTMLInputElement).value)"
          />
          <button
            v-if="bucketMeta[activeBucket].fixKind && pendingCountForBucket(activeBucket) > 0"
            type="button"
            class="gov-btn-primary"
            :disabled="previewLoading || applyingFix"
            @click="emit('open-preview', bucketMeta[activeBucket].fixKind!)"
          >
            预览并批量应用
          </button>
          <button
            v-if="activeBucket === 'standalone-whole-disc' && bucketCount('standalone-whole-disc') > 0 && cueSplitJob?.state !== 'running'"
            type="button"
            class="gov-btn-primary"
            :disabled="cueSplitPreviewLoading || !!cueSplittingTrackId"
            @click="emit('start-cue-split-batch')"
          >
            一键批量无损分轨并标为母带
          </button>
          <button
            v-else-if="activeBucket === 'standalone-whole-disc' && cueSplitJob?.state === 'running'"
            type="button"
            class="gov-btn-subtle"
            @click="emit('stop-cue-split-batch')"
          >
            暂停批量分轨（{{ cueSplitJob.processedDiscs }} / {{ cueSplitJob.totalDiscs }}）
          </button>
          <button
            v-if="activeBucket === 'missing-artwork' && bucketCount('missing-artwork') > 0 && artworkBatchJob?.state !== 'running'"
            type="button"
            class="gov-btn-primary"
            @click="emit('start-artwork-batch', 'missing-artwork')"
          >
            一键批量补齐高置信封面
          </button>
          <button
            v-else-if="(activeBucket === 'missing-artwork' || activeBucket === 'low-res-artwork' || activeBucket === 'non-square-artwork') && artworkBatchJob?.state === 'running'"
            type="button"
            class="gov-btn-subtle"
            @click="emit('stop-artwork-batch')"
          >
            暂停批量补图（{{ artworkBatchJob.processedAlbums }} / {{ artworkBatchJob.totalAlbums }}）
          </button>
          <button
            v-if="activeBucket === 'missing-lyrics' && bucketCount('missing-lyrics') > 0 && lyricsBatchJob?.state !== 'running'"
            type="button"
            class="gov-btn-primary"
            @click="emit('start-lyrics-batch')"
          >
            一键批量补齐同步歌词
          </button>
          <button
            v-else-if="activeBucket === 'missing-lyrics' && lyricsBatchJob?.state === 'running'"
            type="button"
            class="gov-btn-subtle"
            @click="emit('stop-lyrics-batch')"
          >
            暂停补词（{{ lyricsBatchJob.processedTracks }} / {{ lyricsBatchJob.totalTracks }}）
          </button>
          <button type="button" class="gov-btn-ghost" @click="scrollToTop">
            ↑ 回到总览
          </button>
        </div>
      </div>

      <!-- 批量补图 / 批量补词 实时进度横幅 -->
      <div v-if="(activeBucket === 'missing-artwork' || activeBucket === 'low-res-artwork' || activeBucket === 'non-square-artwork') && artworkBatchJob?.state === 'running'" class="gov-split-progress-box">
        <div class="gov-split-progress-head">
          <strong>正在自动补齐高置信封面：{{ artworkBatchJob.currentAlbumLabel || '准备中…' }}</strong>
          <span>{{ artworkBatchJob.processedAlbums }} / {{ artworkBatchJob.totalAlbums }} · 本机提取 {{ artworkBatchJob.localExtractedCount }} · 在线写入 {{ artworkBatchJob.onlineMatchedCount }} · 跳过低置信 {{ artworkBatchJob.skippedLowConfidence }}</span>
        </div>
        <div class="gov-progress-track"><div class="gov-progress-fill" :style="{ width: `${artworkBatchPct}%` }"></div></div>
      </div>
      <div v-if="activeBucket === 'missing-lyrics' && lyricsBatchJob?.state === 'running'" class="gov-split-progress-box">
        <div class="gov-split-progress-head">
          <strong>正在五路多源补齐同步歌词：{{ lyricsBatchJob.currentTrackLabel || '准备中…' }}</strong>
          <span>{{ lyricsBatchJob.processedTracks }} / {{ lyricsBatchJob.totalTracks }} · 已写入 {{ lyricsBatchJob.writtenCount }} · 跳过 {{ lyricsBatchJob.skippedCount }}</span>
        </div>
        <div class="gov-progress-track"><div class="gov-progress-fill" :style="{ width: `${lyricsBatchPct}%` }"></div></div>
      </div>
      <div v-if="activeBucket === 'unclassified-genre' && onlineGenreEnrichJob?.state === 'running'" class="gov-split-progress-box">
        <div class="gov-split-progress-head">
          <strong>MusicBrainz 正在专辑级流派增强：{{ onlineGenreEnrichJob.currentAlbum || '准备中…' }}</strong>
          <span>{{ onlineGenreEnrichJob.processedAlbums }} / {{ onlineGenreEnrichJob.totalAlbums }} · 已增强 {{ onlineGenreEnrichJob.enrichedAlbums }} 张（{{ onlineGenreEnrichJob.enrichedTracks }} 首）· 跳过 {{ onlineGenreEnrichJob.skippedAlbums }}</span>
        </div>
        <div class="gov-progress-track"><div class="gov-progress-fill" :style="{ width: `${genreEnrichPct}%` }"></div></div>
      </div>

      <!-- 纯整轨批量分轨进度条与就地完成/报错提示 -->
      <div v-if="activeBucket === 'standalone-whole-disc' && cueSplitJob && cueSplitJob.state === 'running'" class="gov-split-progress-box">
        <div class="gov-split-progress-head">
          <strong>正在无损分轨：{{ cueSplitJob.currentDiscLabel || '准备中…' }}</strong>
          <span>{{ cueSplitJob.processedDiscs }} / {{ cueSplitJob.totalDiscs }} 张 · 已生成 {{ cueSplitJob.createdTracksTotal }} 首单曲</span>
        </div>
        <div class="gov-progress-track">
          <div class="gov-progress-fill" :style="{ width: `${cueSplitBatchPct}%` }"></div>
        </div>
      </div>
      <div v-else-if="activeBucket === 'standalone-whole-disc' && cueSplitJob && (cueSplitJob.state === 'completed' || cueSplitJob.state === 'stopped') && cueSplitJob.totalDiscs > 0" class="gov-split-progress-box">
        <div class="gov-split-progress-head">
          <strong>
            {{ cueSplitJob.state === 'completed' ? '批量无损分轨已结束' : '批量无损分轨已暂停' }}：
            成功 {{ cueSplitJob.succeededDiscs }} 张（生成 {{ cueSplitJob.createdTracksTotal }} 首）
            <template v-if="cueSplitJob.failedDiscs > 0"> · 失败 {{ cueSplitJob.failedDiscs }} 张</template>
          </strong>
          <span v-if="cueSplitJob.error">{{ cueSplitJob.error }}</span>
        </div>
      </div>

      <!-- Roon 风格多版本发烧专辑分组视图 -->
      <template v-if="activeBucket === 'multi-editions'">
        <div v-if="multiEditionLoading && !multiEditionPage?.items.length" class="gov-empty-state">正在整理多版本发烧专辑分组…</div>
        <div v-else-if="!multiEditionPage || multiEditionPage.items.length === 0" class="gov-empty-state">
          当前筛选下没有多版本专辑分组。
        </div>
        <div v-else class="gov-multi-edition-list">
          <article v-for="group in multiEditionPage.items" :key="group.groupKey" class="gov-edition-group-card">
            <header class="gov-edition-group-head">
              <div>
                <strong>{{ group.pureAlbum }}</strong>
                <span class="gov-edition-group-artist">{{ group.canonicalArtist }} · 共 {{ group.editions.length }} 个版本</span>
              </div>
              <span v-if="group.pinnedRelativeDir" class="gov-applied-badge">已手动锁定首选版</span>
              <span v-else class="gov-conf-badge is-a">按发烧规格自动优选</span>
            </header>
            <div class="gov-edition-items">
              <div
                v-for="ed in group.editions"
                :key="`${ed.rootId}:${ed.relativeDir}`"
                class="gov-edition-row"
                :class="{ 'is-primary': ed.isPinnedPrimary || (!group.pinnedRelativeDir && ed.isAutoWinner) }"
              >
                <div class="gov-edition-row-main">
                  <div class="gov-issue-title-line">
                    <span class="gov-fmt-badge" :class="{ 'is-wav': ed.primaryFormat === 'WAV' }">{{ ed.primaryFormat }}</span>
                    <span v-if="ed.editionLabel" class="gov-dim-badge">{{ ed.editionLabel }}</span>
                    <span v-if="ed.isPinnedPrimary" class="gov-applied-badge">★ 当前锁定首选</span>
                    <span v-else-if="ed.isAutoWinner" class="gov-conf-badge is-a">自动最高规格</span>
                    <strong>{{ ed.albumName }}</strong>
                    <small>({{ ed.trackCount }} 首 · 权重 {{ ed.priorityScore }})</small>
                  </div>
                  <div class="gov-issue-path">{{ ed.relativeDir }}</div>
                </div>
                <div class="gov-issue-actions">
                  <button
                    v-if="!ed.isPinnedPrimary"
                    type="button"
                    class="gov-btn-primary"
                    :disabled="pinningGroupKey === group.groupKey"
                    @click="emit('pin-primary-edition', { groupKey: group.groupKey, edition: ed })"
                  >
                    设为首选版
                  </button>
                  <button
                    v-else
                    type="button"
                    class="gov-btn-subtle"
                    :disabled="pinningGroupKey === group.groupKey"
                    @click="emit('pin-primary-edition', { groupKey: group.groupKey, edition: ed, clear: true })"
                  >
                    取消锁定
                  </button>
                  <button
                    type="button"
                    class="gov-btn-ghost"
                    @click="emit('reveal-in-finder', { rootId: ed.rootId, relativePath: ed.relativeDir })"
                  >
                    Finder
                  </button>
                </div>
              </div>
            </div>
          </article>
          <div v-if="multiEditionPage.hasMore" class="gov-load-more">
            <button type="button" class="gov-btn-ghost" :disabled="multiEditionLoading" @click="emit('load-more-multi-editions')">
              {{ multiEditionLoading ? '加载中…' : `加载更多分组（已显示 ${multiEditionPage.items.length} / ${multiEditionPage.total.toLocaleString()}）` }}
            </button>
          </div>
        </div>
      </template>

      <!-- Mousa 7.1：SACD .iso 母盘资产专用视图 -->
      <template v-else-if="activeBucket === 'sacd-iso-masters'">
        <div class="gov-sacd-bar">
          <button type="button" class="gov-btn-primary" :disabled="sacdMastersLoading" @click="emit('scan-sacd-masters')">
            {{ sacdMastersLoading ? '扫描中…' : '重新扫描曲库 SACD .iso' }}
          </button>
          <button type="button" class="gov-btn-subtle" @click="emit('pick-sacd-extract-binary')">
            {{ sacdExtractAvailable ? `已配置 sacd_extract (${sacdExtractBinaryPath})` : '指定 sacd_extract 路径…' }}
          </button>
          <button
            v-if="sacdExtractAvailable && sacdExtractJob?.state !== 'running'"
            type="button"
            class="gov-btn-primary"
            @click="emit('start-sacd-extract')"
          >
            一键解包待处理母盘为 DSF（绝不删 .iso）
          </button>
          <button
            v-else-if="sacdExtractJob?.state === 'running'"
            type="button"
            class="gov-btn-subtle"
            @click="emit('stop-sacd-extract')"
          >
            暂停解包（{{ sacdExtractJob.processedMasters }}/{{ sacdExtractJob.totalMasters }}）
          </button>
          <span v-else-if="!sacdExtractAvailable" class="gov-card-hint-warn">
            提示：本机尚未检测到 <code>sacd_extract</code>，点击「指定 sacd_extract 路径…」指向可执行文件后即可一键解包为 2.0 DSF（绝不删除 .iso 母盘）。
          </span>
        </div>
        <div v-if="sacdMastersLoading && !(sacdMasters?.length)" class="gov-empty-state">正在检测 Scarlet Book SACD .iso 母盘…</div>
        <div v-else-if="!sacdMasters || sacdMasters.length === 0" class="gov-empty-state">
          尚未发现 SACD .iso 母盘，点击上方「重新扫描曲库 SACD .iso」立即检测。
        </div>
        <div v-else class="gov-issue-list">
          <div v-for="m in sacdMasters" :key="m.assetId" class="gov-issue-row">
            <div class="gov-issue-main">
              <div class="gov-issue-title-line">
                <span class="gov-fmt-badge">SACD ISO</span>
                <span class="gov-applied-badge" v-if="m.extractionStatus === 'linked_dsf'">已关联 {{ m.linkedDsfCount }} 首 DSF</span>
                <span class="gov-conf-badge is-b" v-else>仅母盘待解包</span>
                <strong class="gov-issue-name">{{ m.tocTitle || m.relativePath }}</strong>
                <span v-if="m.tocArtist" class="gov-dim-badge">{{ m.tocArtist }}</span>
                <span v-if="m.stereoTrackCount" class="gov-dim-badge">{{ m.stereoTrackCount }} 轨 2ch</span>
              </div>
              <p class="gov-issue-path">{{ m.relativePath }} · {{ (m.fileSizeBytes / 1e9).toFixed(2) }} GB</p>
            </div>
            <div class="gov-issue-actions">
              <button
                v-if="sacdExtractAvailable && m.extractionStatus !== 'linked_dsf'"
                type="button"
                class="gov-btn-primary"
                @click="emit('start-sacd-extract', [m.assetId])"
              >
                解包为 DSF
              </button>
              <button
                type="button"
                class="gov-btn-ghost"
                @click="emit('reveal-in-finder', { rootId: m.rootId, relativePath: m.relativePath })"
              >
                Finder
              </button>
            </div>
          </div>
        </div>
      </template>

      <template v-else>
      <div class="manual-tabs">
        <label><input type="checkbox" v-model="reviewHistory" /> 显示已核实和忽略项</label>

      </div>
      <div v-if="issueLoading && !issuePage?.items.length" class="gov-empty-state">正在加载明细列表…</div>
      <div v-else-if="!issuePage || (!visibleIssues.length && !issuePage.hasMore)" class="gov-empty-state">
        当前分类下没有待处理项目。
      </div>
      <div v-else class="gov-issue-list">
        <div v-for="item in visibleIssues" :key="item.id" class="gov-issue-row">
          <div class="gov-issue-main">
            <div class="gov-issue-title-line">
              <span v-if="item.audioFormat" class="gov-fmt-badge" :class="{ 'is-wav': item.audioFormat === 'WAV' }">
                {{ item.audioFormat }}
              </span>
              <span v-if="item.confidence !== undefined" class="gov-conf-badge" :class="item.confidence >= 0.95 ? 'is-a' : 'is-b'">
                {{ item.confidence >= 0.95 ? 'A 档' : 'B 档' }}
              </span>
              <span v-if="item.applied" class="gov-applied-badge">已归类</span>
              <strong class="gov-issue-name">
                {{ item.title || item.album || item.relativePath }}
              </strong>
              <span v-if="item.artworkWidth && item.artworkHeight" class="gov-dim-badge">
                {{ item.artworkWidth }}×{{ item.artworkHeight }}
              </span>
              <span v-if="item.editionLabel" class="gov-dim-badge">
                {{ item.editionLabel }}
              </span>
            </div>

            <div class="gov-issue-path">{{ item.relativePath }}</div>

            <!-- Before -> After 字段对照 -->
            <div
              v-if="item.proposedTitle || item.proposedArtist || item.proposedAlbum || item.proposedYear !== undefined || item.proposedEditionLabel"
              class="gov-diff-strip"
            >
              <span v-if="item.proposedTitle" class="gov-diff-item">
                <em>曲名</em>
                <del v-if="item.title">{{ item.title }}</del>
                <span v-else class="gov-null-tag">空</span>
                <span class="gov-arrow">→</span>
                <ins>{{ item.proposedTitle }}</ins>
              </span>
              <span v-if="item.proposedArtist" class="gov-diff-item">
                <em>艺人</em>
                <del v-if="item.artist">{{ item.artist }}</del>
                <span v-else class="gov-null-tag">空</span>
                <span class="gov-arrow">→</span>
                <ins>{{ item.proposedArtist }}</ins>
              </span>
              <span v-if="item.proposedAlbum" class="gov-diff-item">
                <em>专辑</em>
                <del v-if="item.album">{{ item.album }}</del>
                <span v-else class="gov-null-tag">空</span>
                <span class="gov-arrow">→</span>
                <ins>{{ item.proposedAlbum }}</ins>
              </span>
              <span v-if="item.proposedYear !== undefined" class="gov-diff-item">
                <em>年份</em>
                <del v-if="item.year !== undefined">{{ item.year }}</del>
                <span v-else class="gov-null-tag">空</span>
                <span class="gov-arrow">→</span>
                <ins>{{ item.proposedYear }}</ins>
              </span>
              <span v-if="item.proposedEditionLabel" class="gov-diff-item">
                <em>版本</em>
                <del v-if="item.editionLabel">{{ item.editionLabel }}</del>
                <span v-else class="gov-null-tag">空</span>
                <span class="gov-arrow">→</span>
                <ins>{{ item.proposedEditionLabel }}</ins>
              </span>
            </div>

            <div class="gov-issue-reason">
              {{ item.reason }}
              <template v-if="item.detail"> · {{ item.detail }}</template>
            </div>
          </div>

          <div class="gov-issue-actions">
            <template v-if="corrections">
              <button v-if="reviewed(item)" type="button" class="gov-btn-subtle" @click="corrections.perform({action:'review',state:'clear',issueId:item.id,bucket:item.bucket})">{{ reviewed(item)==='ignore'?'已忽略':'已核实' }} · 恢复提醒</button>
              <template v-else>
                <button type="button" class="gov-btn-subtle" @click="corrections.perform({action:'review',state:'verified',issueId:item.id,bucket:item.bucket})">已核实</button>
                <button type="button" class="gov-btn-ghost" @click="corrections.perform({action:'review',state:'ignore',issueId:item.id,bucket:item.bucket})">忽略不再提醒</button>
              </template>
            </template>
            <!-- 重复根目录：安全移除子根登记 -->
            <button
              v-if="item.bucket === 'overlapping-roots' && item.rootId"
              type="button"
              class="gov-btn-danger-outline"
              :disabled="removingRootId === item.rootId"
              @click="emit('remove-overlapping-root', item.rootId)"
            >
              {{ removingRootId === item.rootId ? '移除登记中…' : '移除重复子根（保留磁盘文件）' }}
            </button>

            <!-- 纯整轨：支持无损分轨并自动标为母带 + 手动切换角色 -->
            <template v-else-if="item.bucket === 'standalone-whole-disc' && item.trackId">
              <button
                type="button"
                class="gov-btn-primary"
                :disabled="cueSplitPreviewLoading || cueSplittingTrackId === item.trackId || cueSplitJob?.state === 'running'"
                @click="emit('open-cue-split-preview', item)"
              >
                {{ cueSplittingTrackId === item.trackId ? '分轨中…' : '无损分轨 → 母带' }}
              </button>
              <button
                type="button"
                class="gov-btn-subtle"
                @click="emit('toggle-track-role', item)"
              >
                {{ item.role === 'whole_disc_master' ? '恢复为单曲' : '仅标为母带' }}
              </button>
            </template>

            <!-- 无 CUE 疑似整轨：联网生成虚拟 CUE 分轨 或 仅标为母带 -->
            <template v-else-if="item.bucket === 'uncued-whole-disc' && item.trackId">
              <button
                type="button"
                class="gov-btn-primary"
                @click="emit('open-virtual-cue', item)"
              >
                联网生成虚拟 CUE 分轨
              </button>
              <button
                type="button"
                class="gov-btn-subtle"
                @click="emit('toggle-track-role', item)"
              >
                {{ item.role === 'whole_disc_master' ? '恢复为单曲' : '仅标为母带' }}
              </button>
            </template>

            <!-- 缺失标签 / 无名音轨目录：支持按在线专辑曲目表对齐整个目录 -->
            <button
              v-else-if="(item.bucket === 'missing-metadata' || item.bucket === 'generic-track-names') && item.rootId"
              type="button"
              :class="item.bucket === 'generic-track-names' ? 'gov-btn-primary' : 'gov-btn-subtle'"
              @click="emit('open-folder-align', item)"
            >
              按在线曲目表对齐目录
            </button>

            <!-- 同步歌词缺失：单曲查找歌词 -->
            <button
              v-else-if="item.bucket === 'missing-lyrics' && item.trackId"
              type="button"
              class="gov-btn-primary"
              @click="emit('open-lyrics-modal', item)"
            >
              查找歌词
            </button>

            <!-- 已有分轨的整轨：单独切换角色 -->
            <button
              v-else-if="item.bucket === 'whole-disc-with-splits' && item.trackId"
              type="button"
              class="gov-btn-subtle"
              @click="emit('toggle-track-role', item)"
            >
              {{ item.role === 'whole_disc_master' ? '恢复为日常单曲' : '标记为整轨母带' }}
            </button>

            <!-- 封面桶：搜图并保存至私有库 -->
            <button
              v-else-if="item.bucket === 'missing-artwork' || item.bucket === 'low-res-artwork' || item.bucket === 'non-square-artwork'"
              type="button"
              class="gov-btn-primary"
              @click="emit('open-cover-picker', item)"
            >
              {{ item.bucket === 'missing-artwork' ? '补齐封面' : '升级高清封面' }}
            </button>

            <!-- 通用快捷操作：单条手工编辑标签 + Finder 定位 -->
            <button
              v-if="item.trackId && item.bucket !== 'overlapping-roots'"
              type="button"
              class="gov-btn-ghost"
              @click="emit('open-manual-edit', item)"
            >
              编辑
            </button>
            <button
              v-if="item.rootId && item.relativePath && item.bucket !== 'overlapping-roots'"
              type="button"
              class="gov-btn-ghost"
              @click="emit('reveal-in-finder', item)"
            >
              Finder
            </button>
          </div>
        </div>

        <div v-if="issuePage.hasMore" class="gov-load-more">
          <button type="button" class="gov-btn-ghost" :disabled="issueLoading" @click="emit('load-more')">
            {{ issueLoading ? '加载中…' : `加载更多（已显示 ${issuePage.items.length} / ${issuePage.total.toLocaleString()}）` }}
          </button>
        </div>
      </div>
      </template>
    </section>

    <!-- 治理批次审计与一键撤回 -->
    <section v-if="health && health.recentBatches.length > 0" class="gov-batch-panel" aria-label="治理历史与一键撤回">
      <div class="gov-batch-head">
        <h3>最近治理记录（全批次支持一键撤回）</h3>
        <span>共 {{ health.recentBatches.length }} 条</span>
      </div>
      <div class="gov-batch-list">
        <div v-for="batch in health.recentBatches" :key="batch.batchId" class="gov-batch-row">
          <div class="gov-batch-info">
            <strong>{{ batch.title }}</strong>
            <small>
              {{ formatTime(batch.createdAt) }} · 影响 {{ batch.affectedCount.toLocaleString() }} 条
              <template v-if="batch.revertedAt"> · 已于 {{ formatTime(batch.revertedAt) }} 撤回</template>
            </small>
          </div>
          <button
            v-if="!batch.revertedAt"
            type="button"
            class="gov-btn-ghost"
            :disabled="undoingBatchId === batch.batchId"
            @click="emit('undo-batch', batch.batchId)"
          >
            {{ undoingBatchId === batch.batchId ? '撤回中…' : '一键撤回' }}
          </button>
          <span v-else class="gov-reverted-pill">已撤回</span>
        </div>
      </div>
    </section>

    </template>
    </template>
    <!-- 弹窗 1：批量修复 Before -> After 预览确认 -->
    <Teleport to="body">
    <div v-if="preview" class="gov-modal-backdrop" role="dialog" aria-modal="true" @click.self="emit('close-preview')">
      <div class="gov-modal">
        <header class="gov-modal-head">
          <div>
            <p class="section-kicker">变更前预览（零破坏性写入独立治理库）</p>
            <h3>{{ preview.title }}</h3>
            <p class="gov-modal-desc">{{ preview.description }}</p>
          </div>
          <button type="button" class="gov-btn-ghost" @click="emit('close-preview')">关闭</button>
        </header>

        <div class="gov-preview-stats">
          <span>候选总数：<strong>{{ preview.totalCandidates.toLocaleString() }}</strong></span>
          <span>A 档高置信度 (≥95%)：<strong>{{ preview.tierACount.toLocaleString() }}</strong></span>
          <span>B 档路径推断：<strong>{{ preview.tierBCount.toLocaleString() }}</strong></span>
        </div>

        <div class="gov-modal-body">
          <div v-for="s in preview.samples" :key="s.id" class="gov-preview-sample">
            <div class="gov-preview-sample-top">
              <span v-if="s.audioFormat" class="gov-fmt-badge" :class="{ 'is-wav': s.audioFormat === 'WAV' }">{{ s.audioFormat }}</span>
              <span class="gov-issue-path">{{ s.relativePath }}</span>
            </div>
            <div class="gov-diff-strip">
              <span v-if="s.proposedTitle" class="gov-diff-item">
                <em>曲名</em> <del v-if="s.title">{{ s.title }}</del><span v-else class="gov-null-tag">空</span> → <ins>{{ s.proposedTitle }}</ins>
              </span>
              <span v-if="s.proposedArtist" class="gov-diff-item">
                <em>艺人</em> <del v-if="s.artist">{{ s.artist }}</del><span v-else class="gov-null-tag">空</span> → <ins>{{ s.proposedArtist }}</ins>
              </span>
              <span v-if="s.proposedAlbum" class="gov-diff-item">
                <em>专辑</em> <del v-if="s.album">{{ s.album }}</del><span v-else class="gov-null-tag">空</span> → <ins>{{ s.proposedAlbum }}</ins>
              </span>
              <span v-if="s.proposedYear !== undefined" class="gov-diff-item">
                <em>年份</em> <del v-if="s.year !== undefined">{{ s.year }}</del><span v-else class="gov-null-tag">空</span> → <ins>{{ s.proposedYear }}</ins>
              </span>
              <span v-if="s.proposedEditionLabel" class="gov-diff-item">
                <em>版本</em> <del v-if="s.editionLabel">{{ s.editionLabel }}</del><span v-else class="gov-null-tag">空</span> → <ins>{{ s.proposedEditionLabel }}</ins>
              </span>
              <span v-if="preview.kind === 'mark-whole-disc-masters'" class="gov-diff-item">
                <em>角色</em> <del>日常单曲</del> → <ins>整轨母带（录音保留）</ins>
              </span>
            </div>
          </div>
          <p v-if="preview.totalCandidates > preview.samples.length" class="gov-preview-more">
            以上展示前 {{ preview.samples.length }} 条抽样，确认后将批量应用全部 {{ preview.totalCandidates.toLocaleString() }} 条（生成独立批次，随时可一键撤回）。
          </p>
        </div>

        <footer class="gov-modal-foot">
          <button type="button" class="gov-btn-ghost" @click="emit('close-preview')">取消</button>
          <button
            type="button"
            class="gov-btn-primary"
            :disabled="applyingFix || preview.totalCandidates === 0"
            @click="emit('confirm-apply-fix', preview.kind)"
          >
            {{ applyingFix ? '正在写入治理库…' : `确认应用全部 ${preview.totalCandidates.toLocaleString()} 条` }}
          </button>
        </footer>
      </div>
    </div>

    <!-- 弹窗 2：艺人规范别名词典 -->
    <div v-if="aliasModalOpen" class="gov-modal-backdrop" role="dialog" aria-modal="true" @click.self="aliasModalOpen = false">
      <div class="gov-modal">
        <header class="gov-modal-head">
          <div>
            <p class="section-kicker">艺人规范词典（保留原名用于搜索）</p>
            <h3>自定义艺人别名合并规则</h3>
          </div>
          <button type="button" class="gov-btn-ghost" @click="aliasModalOpen = false">关闭</button>
        </header>

        <form class="gov-alias-form" @submit.prevent="submitNewAlias">
          <input v-model="newAliasInput" type="text" class="gov-search-input" placeholder="原名 / 异体名（如 王靖雯、G.E.M.）" required />
          <span class="gov-arrow">→</span>
          <input v-model="newCanonicalInput" type="text" class="gov-search-input" placeholder="规范简体艺人名（如 王菲、邓紫棋）" required />
          <button type="submit" class="gov-btn-primary">添加规则</button>
        </form>

        <div class="gov-alias-filter">
          <input v-model="aliasFilter" type="search" class="gov-search-input" placeholder="筛选已有规则…" />
          <span>共 {{ filteredAliases.length }} 条规则</span>
        </div>

        <div class="gov-modal-body">
          <div v-if="aliasesLoading" class="gov-empty-state">加载中…</div>
          <div v-for="rule in filteredAliases" :key="rule.aliasKey" class="gov-alias-row">
            <div class="gov-alias-pair">
              <span class="gov-alias-from">{{ rule.aliasDisplay }}</span>
              <span class="gov-arrow">→</span>
              <strong class="gov-alias-to">{{ rule.canonicalName }}</strong>
              <span v-if="rule.builtIn" class="gov-builtin-tag">内置</span>
            </div>
            <button type="button" class="gov-btn-subtle" @click="emit('remove-artist-alias', rule.aliasKey)">删除</button>
          </div>
        </div>
      </div>
    </div>

    <!-- 弹窗 3：专辑封面检索与 私有封面保存（含本机扫图/内嵌提取 + 拖拽/粘贴/选文件 + 在线多源） -->
    <div
      v-if="coverTarget"
      class="gov-modal-backdrop"
      role="dialog"
      aria-modal="true"
      @click.self="emit('close-cover-picker')"
      tabindex="-1" @keydown="keepDialogFocus" @keydown.esc.prevent.stop="emit('close-cover-picker')"
      @paste="handleCoverPaste"
    >
      <div class="gov-modal is-wide">
        <header class="gov-modal-head">
          <div>
            <p class="section-kicker">锁定所选专辑封面</p>
            <h3>{{ coverTarget.album || coverTarget.relativePath }}</h3>
            <p class="gov-modal-desc">目标目录：{{ coverTarget.relativePath }}</p>
          </div>
          <div class="gov-issue-actions">
            <button
              v-if="coverTarget.rootId"
              type="button"
              class="gov-btn-ghost"
              @click="emit('reveal-in-finder', coverTarget)"
            >
              Finder 打开目录
            </button>
            <button ref="dialogClose" type="button" class="gov-btn-ghost" @click="emit('close-cover-picker')">关闭</button>
          </div>
        </header>

        <form class="gov-cover-search-bar" @submit.prevent="emit('search-covers')">
          <input
            type="search"
            class="gov-search-input"
            :value="coverSearchQuery"
            placeholder="输入 艺人 专辑名 搜索高清封面…"
            @input="emit('update:coverSearchQuery', ($event.target as HTMLInputElement).value)"
          />
          <button type="submit" class="gov-btn-primary" :disabled="coverSearching">
            {{ coverSearching ? '搜索中…' : '在线搜图' }}
          </button>
        </form>
        <div class="mpc-web-cover-row">
          <span>冷门绝版网页搜图：</span>
          <button type="button" class="gov-btn-subtle" @click="openWebCoverSearch('douban')">豆瓣音乐</button>
          <button type="button" class="gov-btn-subtle" @click="openWebCoverSearch('bing')">Bing 图片</button>
          <button type="button" class="gov-btn-subtle" @click="openWebCoverSearch('google')">Google 图片</button>
          <small v-if="webSearchCopiedHint" class="mpc-web-hint">{{ webSearchCopiedHint }}</small>
        </div>
        <p v-if="actionError" class="gov-banner is-error" role="alert">{{ actionError }}</p>

        <label class="gov-overwrite-toggle"><input v-model="syncCover" type="checkbox" :disabled="!sourceEnabled||!!coverApplyingUrl" /> 同步写回封面到原目录 · {{ writeHint }}</label>
        <!-- 本机拖拽 / 选文件 / Cmd+V 粘贴图片 / 粘贴 URL -->
        <div
          class="gov-cover-dropzone"
          :class="{ 'is-dragover': coverDragOver }"
          @dragover.prevent="coverDragOver = true"
          @dragleave.prevent="coverDragOver = false"
          @drop.prevent="handleArtworkFileDrop"
        >
          <div class="gov-cover-drop-copy">
            <strong>拖入 JPG / PNG 封面图到此处，或直接按 ⌘V 粘贴剪贴板图片</strong>
            <div class="gov-cover-drop-controls">
              <input ref="coverFileInputRef" type="file" accept="image/jpeg,image/png" class="sr-only" @change="handleCoverFilePick" />
              <button type="button" class="gov-btn-subtle" :disabled="coverApplyingUrl.length > 0" @click="coverFileInputRef?.click()">
                选择本机图片文件
              </button>
              <form class="gov-cover-url-form" @submit.prevent="submitPastedCoverUrl">
                <input
                  v-model="coverPastedUrl"
                  type="url"
                  class="gov-search-input"
                  placeholder="或粘贴图片直链 https://… 回车写入"
                />
                <button type="submit" class="gov-btn-subtle" :disabled="!coverPastedUrl.trim() || coverApplyingUrl.length > 0">
                  从链接写入
                </button>
              </form>
            </div>
          </div>
        </div>

        <label class="gov-overwrite-toggle">
          <input
            type="checkbox"
            :checked="coverOverwriteExisting"
            @change="emit('update:coverOverwriteExisting', ($event.target as HTMLInputElement).checked)"
          />
          <span>允许替换 Mousa 中已保存的封面。</span>
        </label>

        <div class="gov-modal-body">
          <!-- 本机目录 Scans/Booklet 与音轨内嵌候选 -->
          <template v-if="localCoverCandidates.length > 0">
            <p class="gov-subsection-title">本机目录扫图 &amp; 音轨内嵌封面（{{ localCoverCandidates.length }} 张，零网络延迟）</p>
            <div class="gov-cover-grid">
              <div v-for="cand in localCoverCandidates" :key="cand.id" class="gov-cover-card">
                <div class="gov-cover-thumb">
                  <img v-if="cand.previewUrl" :src="cand.previewUrl" :alt="cand.sourceLabel" loading="lazy" />
                  <span class="gov-cover-source">{{ cand.source === 'embedded' ? '内嵌封面' : '目录扫图' }}</span>
                </div>
                <div class="gov-cover-meta">
                  <strong>{{ cand.sourceLabel }}</strong>
                  <small v-if="cand.width && cand.height">{{ cand.width }}×{{ cand.height }}</small>
                </div>
                <button
                  type="button"
                  class="gov-btn-primary"
                  :disabled="coverApplyingUrl.length > 0"
                  @click="emit('apply-cover', cand)"
                >
                  {{ coverApplyingUrl === cand.id ? '正在写入…' : '采用此封面' }}
                </button>
              </div>
            </div>
          </template>

          <p class="gov-subsection-title">在线高清官方封面（Apple Music 港/台/美区 · 网易云 · Deezer）</p>
          <div v-if="coverSearching" class="gov-empty-state">正在从 Apple Music / 网易云 / Deezer 检索高清官方封面…</div>
          <div v-else-if="coverCandidates.length === 0" class="gov-empty-state">
            暂未搜到匹配封面，可精简关键词重试，或直接拖入/粘贴本机图片写入。
          </div>
          <div v-else class="gov-cover-grid">
            <div v-for="cand in coverCandidates" :key="cand.id" class="gov-cover-card">
              <div class="gov-cover-thumb">
                <img :src="cand.previewUrl" :alt="cand.albumName" loading="lazy" />
                <span class="gov-cover-source">{{ cand.sourceLabel }}</span>
              </div>
              <div class="gov-cover-meta">
                <strong>{{ cand.albumName }}</strong>
                <small>{{ cand.artistName }}</small>
                <small v-if="cand.width && cand.height">{{ cand.width }}×{{ cand.height }}</small>
              </div>
              <button
                type="button"
                class="gov-btn-primary"
                :disabled="coverApplyingUrl.length > 0"
                @click="emit('apply-cover', cand)"
              >
                {{ coverApplyingUrl === cand.id || coverApplyingUrl === cand.imageUrl ? '正在写入…' : syncCover ? '保存并同步' : '保存至私有库' }}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 弹窗 4：纯整轨 CUE 无损分轨预览与确认 -->
    <div v-if="cueSplitPreview" class="gov-modal-backdrop" role="dialog" aria-modal="true" @click.self="emit('close-cue-split-preview')">
      <div class="gov-modal is-wide">
        <header class="gov-modal-head">
          <div>
            <p class="section-kicker">无损分轨预览 · 原整轨与 CUE 完整保留供录音模块</p>
            <h3>{{ cueSplitPreview.album }} — {{ cueSplitPreview.artist }}</h3>
            <p class="gov-modal-desc">
              源文件：{{ cueSplitPreview.sourceRelativePath }}
            </p>
          </div>
          <button type="button" class="gov-btn-ghost" :disabled="!!cueSplittingTrackId" @click="emit('close-cue-split-preview')">关闭</button>
        </header>

        <div class="gov-preview-stats">
          <span>输出格式：<strong>{{ cueSplitPreview.outputFormatLabel }}</strong></span>
          <span>共切分：<strong>{{ cueSplitPreview.totalTracks }} 首单曲</strong></span>
          <span v-if="cueSplitPreview.alreadyExistingCount > 0">目录已存在（跳过不覆盖）：<strong>{{ cueSplitPreview.alreadyExistingCount }} 首</strong></span>
        </div>
        <p v-if="health?.sourceWriteEnabled === false" class="gov-banner is-error" role="status">
          当前「源文件写入」权限未开启，执行无损分轨会先被保护拦截。请先前往「设置 → 高级 → 资料整理 → 音乐文件写入」勾选「允许修改源文件」后再确认。
        </p>
        <p v-if="actionError" class="gov-banner is-error" role="alert">{{ actionError }}</p>

        <label class="gov-overwrite-toggle">
          <input
            type="checkbox"
            :checked="cueSplitMarkAsMaster"
            :disabled="!!cueSplittingTrackId"
            @change="emit('update:cueSplitMarkAsMaster', ($event.target as HTMLInputElement).checked)"
          />
          <span>分轨完成后自动将原整轨标记为「整轨母带」（保留原文件供录音模块，不混入日常推荐）</span>
        </label>

        <div class="gov-modal-body">
          <div v-for="tr in cueSplitPreview.tracks" :key="tr.trackNumber" class="gov-split-track-row">
            <span class="gov-split-num">{{ String(tr.trackNumber).padStart(2, '0') }}</span>
            <div class="gov-split-track-info">
              <strong>{{ tr.title }}</strong>
              <small>{{ tr.outputFileName }}</small>
            </div>
            <span class="gov-split-time">
              {{ formatMs(tr.startMs) }} – {{ formatMs(tr.endMs) }}
              <template v-if="tr.durationMs"> ({{ formatMs(tr.durationMs) }})</template>
            </span>
            <span v-if="tr.alreadyExists" class="gov-applied-badge">已存在</span>
          </div>
        </div>

        <footer class="gov-modal-foot">
          <button type="button" class="gov-btn-ghost" :disabled="!!cueSplittingTrackId" @click="emit('close-cue-split-preview')">取消</button>
          <button
            type="button"
            class="gov-btn-primary"
            :disabled="!!cueSplittingTrackId"
            @click="emit('confirm-cue-split')"
          >
            {{ cueSplittingTrackId ? `正在无损切分 ${cueSplitPreview.totalTracks} 首 ${cueSplitPreview.outputFormat}…` : `开始无损分轨（输出 ${cueSplitPreview.outputFormat}）` }}
          </button>
        </footer>
      </div>
    </div>

    <!-- 弹窗 5：无 CUE 整轨「联网曲目表 + 静音谷底 → 虚拟 CUE」工作室 -->
    <div v-if="virtualCueTarget" class="gov-modal-backdrop" role="dialog" aria-modal="true" @click.self="emit('close-virtual-cue')">
      <div class="gov-modal is-wide">
        <header class="gov-modal-head">
          <div>
            <p class="section-kicker">虚拟 CUE 工作室 · 在线曲目表 + 静音谷底吸附</p>
            <h3>{{ virtualCuePlan ? `${virtualCuePlan.album} — ${virtualCuePlan.artist}` : (virtualCueTarget.album || virtualCueTarget.title || virtualCueTarget.relativePath) }}</h3>
            <p class="gov-modal-desc">源文件：{{ virtualCueTarget.relativePath }}</p>
          </div>
          <button type="button" class="gov-btn-ghost" :disabled="virtualCueApplying" @click="emit('close-virtual-cue')">关闭</button>
        </header>
        <p v-if="health?.sourceWriteEnabled === false" class="gov-banner is-error" role="status">
          当前「源文件写入」权限未开启，你可以先检索曲目表和预览切点；正式分轨前请先前往「设置 → 高级 → 资料整理 → 音乐文件写入」勾选「允许修改源文件」。
        </p>
        <p v-if="actionError" class="gov-banner is-error" role="alert">{{ actionError }}</p>

        <!-- 步骤 1：选择官方专辑曲目表 -->
        <template v-if="!virtualCuePlan">
          <form class="gov-cover-search-bar" @submit.prevent="emit('search-online-albums', virtualCueSearchQuery)">
            <input
              type="search"
              class="gov-search-input"
              :value="virtualCueSearchQuery"
              placeholder="输入 歌手 专辑名 检索官方曲目表与单曲时长…"
              @input="emit('update:virtualCueSearchQuery', ($event.target as HTMLInputElement).value)"
            />
            <button type="submit" class="gov-btn-primary" :disabled="onlineAlbumsLoading || virtualCueBuilding">
              {{ onlineAlbumsLoading ? '检索中…' : '检索曲目表' }}
            </button>
            <button
              type="button"
              class="gov-btn-subtle"
              :disabled="virtualCueBuilding"
              @click="emit('build-silence-only-virtual-cue')"
            >
              跳过搜表 · 纯静音谷底切分
            </button>
          </form>

          <div class="gov-modal-body">
            <div v-if="virtualCueBuilding" class="gov-empty-state">正在只读扫描整轨音频静音谷底并吸附官方曲目切点（大文件约需数秒）…</div>
            <div v-else-if="onlineAlbumsLoading" class="gov-empty-state">正在从 Apple Music / 网易云拉取官方专辑曲目表…</div>
            <div v-else-if="onlineAlbums.length === 0" class="gov-empty-state">暂未找到匹配专辑，可精简关键词（例如只留「歌手 专辑名」）重试。</div>
            <div v-else class="gov-online-album-list">
              <div v-for="alb in onlineAlbums" :key="alb.id" class="gov-online-album-row">
                <img v-if="alb.artworkUrl" :src="alb.artworkUrl" :alt="alb.albumName" class="gov-online-album-thumb" />
                <div class="gov-online-album-info">
                  <strong>{{ alb.albumName }}</strong>
                  <small>
                    {{ alb.artistName }}
                    <template v-if="alb.year"> · {{ alb.year }}</template>
                    · {{ alb.trackCount }} 首
                    <template v-if="alb.totalDurationMs"> · 总时长 {{ formatMs(alb.totalDurationMs) }}</template>
                    · {{ alb.sourceLabel }}
                  </small>
                  <div class="gov-online-track-preview">
                    {{ alb.tracks.slice(0, 5).map(t => `${t.trackNumber}.${t.title}`).join(' / ') }}
                    <template v-if="alb.tracks.length > 5"> …</template>
                  </div>
                </div>
                <button
                  type="button"
                  class="gov-btn-primary"
                  :disabled="virtualCueBuilding"
                  @click="emit('select-virtual-cue-album', alb)"
                >
                  扫描静音并生成虚拟 CUE
                </button>
              </div>
            </div>
          </div>
        </template>

        <!-- 步骤 2：静音谷底切点核对、手工微调与无损分轨 -->
        <template v-else>
          <div class="gov-preview-stats">
            <span>输出：<strong>{{ virtualCuePlan.outputFormatLabel }}</strong></span>
            <span>整轨实测：<strong>{{ formatMs(virtualCuePlan.audioTotalDurationMs) }}</strong></span>
            <span v-if="virtualCuePlan.officialTotalDurationMs">
              官方总长：<strong>{{ formatMs(virtualCuePlan.officialTotalDurationMs) }}</strong>
              <template v-if="virtualCuePlan.durationDeltaMs !== undefined">（差 {{ Math.round(virtualCuePlan.durationDeltaMs / 1000) }} 秒）</template>
            </span>
            <span>静音谷底：<strong>{{ virtualCuePlan.silenceValleyCount }} 处</strong></span>
          </div>

          <p v-if="virtualCuePlan.gaplessWarningCount > 0" class="gov-banner is-error">
            检测到 {{ virtualCuePlan.gaplessWarningCount }} 处切点附近无明显静音间隔（可能为 Live 演唱会或无缝连曲）。
            你可以直接修改下方 MM:SS 起始时间，或取消分轨、把原整轨保留为录音母带。
          </p>

          <div class="gov-vcue-options">
            <label class="gov-overwrite-toggle">
              <input
                type="checkbox"
                :checked="virtualCueWriteFile"
                :disabled="virtualCueApplying"
                @change="emit('update:virtualCueWriteFile', ($event.target as HTMLInputElement).checked)"
              />
              <span>同步在原目录生成标准 UTF-8 <code>.cue</code> 文件（绝不覆盖已有文件）</span>
            </label>
            <label class="gov-overwrite-toggle">
              <input
                type="checkbox"
                :checked="virtualCueMarkMaster"
                :disabled="virtualCueApplying"
                @change="emit('update:virtualCueMarkMaster', ($event.target as HTMLInputElement).checked)"
              />
              <span>分轨后自动将原整轨标为「整轨母带」（保留供录音模块）</span>
            </label>
          </div>

          <div class="gov-modal-body">
            <div v-for="(tr, idx) in editedVirtualTracks" :key="tr.trackNumber" class="gov-split-track-row">
              <span class="gov-split-num">{{ String(tr.trackNumber).padStart(2, '0') }}</span>
              <input v-model="tr.title" type="text" class="gov-inline-edit-title" :disabled="virtualCueApplying" />
              <input
                v-model="tr.startTimeText"
                type="text"
                class="gov-inline-edit-time"
                :disabled="idx === 0 || virtualCueApplying"
                title="切分起始时间 MM:SS"
              />
              <span
                class="gov-snap-badge"
                :class="tr.snapStatus === 'gapless-warning' ? 'is-warn' : 'is-ok'"
              >
                <template v-if="tr.snapStatus === 'start'">起始 00:00</template>
                <template v-else-if="tr.snapStatus === 'snapped'">
                  已吸附谷底{{ tr.snapOffsetMs !== undefined ? ` (${tr.snapOffsetMs >= 0 ? '+' : ''}${(tr.snapOffsetMs / 1000).toFixed(1)}s)` : '' }}
                </template>
                <template v-else>无明显静音</template>
              </span>
              <button
                v-if="idx > 0 && editedVirtualTracks.length > 2"
                type="button"
                class="gov-btn-ghost"
                :disabled="virtualCueApplying"
                title="删除此切点"
                @click="removeVirtualCueSplitPoint(idx)"
              >
                ×
              </button>
            </div>
          </div>

          <footer class="gov-modal-foot">
            <button type="button" class="gov-btn-ghost" :disabled="virtualCueApplying" @click="emit('back-virtual-cue-albums')">← 重选专辑</button>
            <button type="button" class="gov-btn-subtle" :disabled="virtualCueApplying" @click="addVirtualCueSplitPoint">+ 添加切点</button>
            <button
              type="button"
              class="gov-btn-primary"
              :disabled="virtualCueApplying"
              @click="submitVirtualCueSplit"
            >
              {{ virtualCueApplying ? `正在按虚拟 CUE 无损分轨 ${editedVirtualTracks.length} 首…` : `确认按虚拟 CUE 无损分轨（输出 ${virtualCuePlan.outputFormat}）` }}
            </button>
          </footer>
        </template>
      </div>
    </div>

    <!-- 弹窗 6：无 CUE 已分轨目录 -> 按在线专辑曲目表对齐补全标签 -->
    <div v-if="folderAlignTarget" class="gov-modal-backdrop" role="dialog" aria-modal="true" @click.self="emit('close-folder-align')">
      <div class="gov-modal is-wide">
        <header class="gov-modal-head">
          <div>
            <p class="section-kicker">目录曲目对齐 · 按序号与 64KB 真实时长校验</p>
            <h3>{{ folderAlignPreview ? `${folderAlignPreview.albumName} — ${folderAlignPreview.artistName}` : folderAlignTarget.label }}</h3>
            <p class="gov-modal-desc">目标专辑目录：{{ folderAlignTarget.label }}</p>
          </div>
          <button type="button" class="gov-btn-ghost" :disabled="folderAlignApplying" @click="emit('close-folder-align')">关闭</button>
        </header>
        <p v-if="actionError" class="gov-banner is-error" role="alert">{{ actionError }}</p>

        <template v-if="!folderAlignPreview">
          <form class="gov-cover-search-bar" @submit.prevent="emit('search-online-albums', folderAlignSearchQuery)">
            <input
              type="search"
              class="gov-search-input"
              :value="folderAlignSearchQuery"
              placeholder="输入 歌手 专辑名 检索官方曲目表…"
              @input="emit('update:folderAlignSearchQuery', ($event.target as HTMLInputElement).value)"
            />
            <button type="submit" class="gov-btn-primary" :disabled="onlineAlbumsLoading">
              {{ onlineAlbumsLoading ? '检索中…' : '检索曲目表' }}
            </button>
          </form>

          <div class="gov-modal-body">
            <div v-if="folderAlignLoading" class="gov-empty-state">正在读取目录音轨时长并逐曲对齐…</div>
            <div v-else-if="onlineAlbumsLoading" class="gov-empty-state">正在检索在线官方专辑曲目表…</div>
            <div v-else-if="onlineAlbums.length === 0" class="gov-empty-state">暂未找到匹配专辑，可修改关键词重试。</div>
            <div v-else class="gov-online-album-list">
              <div v-for="alb in onlineAlbums" :key="alb.id" class="gov-online-album-row">
                <img v-if="alb.artworkUrl" :src="alb.artworkUrl" :alt="alb.albumName" class="gov-online-album-thumb" />
                <div class="gov-online-album-info">
                  <strong>{{ alb.albumName }}</strong>
                  <small>
                    {{ alb.artistName }}
                    <template v-if="alb.year"> · {{ alb.year }}</template>
                    · {{ alb.trackCount }} 首 · {{ alb.sourceLabel }}
                  </small>
                  <div class="gov-online-track-preview">
                    {{ alb.tracks.slice(0, 5).map(t => `${t.trackNumber}.${t.title}`).join(' / ') }}
                  </div>
                </div>
                <button
                  type="button"
                  class="gov-btn-primary"
                  :disabled="folderAlignLoading"
                  @click="emit('select-folder-align-album', alb)"
                >
                  预览逐曲对齐
                </button>
              </div>
            </div>
          </div>
        </template>

        <template v-else>
          <div class="gov-preview-stats">
            <span>本地曲目：<strong>{{ folderAlignPreview.localTrackCount }} 首</strong></span>
            <span>官方曲目：<strong>{{ folderAlignPreview.officialTrackCount }} 首</strong></span>
            <span>成功匹配：<strong>{{ folderAlignPreview.matchedCount }} 首</strong></span>
          </div>

          <div class="gov-modal-body">
            <div v-for="m in folderAlignPreview.items" :key="m.trackId" class="gov-split-track-row">
              <span class="gov-fmt-badge" :class="{ 'is-wav': m.audioFormat === 'WAV' }">{{ m.audioFormat }}</span>
              <div class="gov-split-track-info">
                <strong>
                  <del v-if="m.currentTitle">{{ m.currentTitle }}</del>
                  <span v-else class="gov-null-tag">无标题</span>
                  <span class="gov-arrow"> → </span>
                  <ins v-if="m.proposedTitle">{{ m.proposedTitle }}</ins>
                  <span v-else>未匹配</span>
                </strong>
                <small>{{ m.relativePath }}</small>
              </div>
              <span class="gov-split-time">
                本地 {{ formatMs(m.currentDurationMs) }} / 官方 {{ formatMs(m.officialDurationMs) }}
                <template v-if="m.durationDeltaMs !== undefined">（差 {{ Math.round(m.durationDeltaMs / 1000) }}s）</template>
              </span>
            </div>
          </div>

          <footer class="gov-modal-foot">
            <button type="button" class="gov-btn-ghost" :disabled="folderAlignApplying" @click="emit('back-folder-align-albums')">← 重选专辑</button>
            <button
              type="button"
              class="gov-btn-primary"
              :disabled="folderAlignApplying || folderAlignPreview.matchedCount === 0"
              @click="emit('confirm-folder-align')"
            >
              {{ folderAlignApplying ? '正在写入治理库…' : `确认补全全部 ${folderAlignPreview.matchedCount} 首标签` }}
            </button>
          </footer>
        </template>
      </div>
    </div>

    <!-- 弹窗 7：单条手工编辑曲目标签 -->
    <div v-if="manualEditTarget" @keydown="keepDialogFocus" @keydown.esc.stop.prevent="requestManualClose" class="gov-modal-backdrop" role="dialog" aria-modal="true" @click.self="requestManualClose">
      <div class="gov-modal">
        <header class="gov-modal-head">
          <div>
            <p class="section-kicker">锁定人工修改的字段 · 自动补齐将保留这些选择</p>
            <h3>{{ editAlbumContext?'整理专辑信息':'编辑曲目标签' }}</h3>
            <p class="gov-modal-desc">{{ manualEditTarget.relativePath }}</p>
          </div>
          <div class="gov-issue-actions">
            <button
              v-if="manualEditTarget.rootId && manualEditTarget.relativePath"
              type="button"
              class="gov-btn-ghost"
              @click="emit('reveal-in-finder', manualEditTarget)"
            >
              在访达中打开
            </button>
            <button ref="dialogClose" type="button" class="gov-btn-ghost" :disabled="manualEditSaving" @click="requestManualClose">关闭</button>
          </div>
        </header>
        <p v-if="actionError" class="gov-banner is-error" role="alert">{{ actionError }}</p>
        <div v-if="confirmDiscard" class="manual-tabs" role="alert">
          有修改尚未保存。
          <button ref="keepEditing" type="button" class="gov-btn-subtle" @click="confirmDiscard=false; dialogClose?.focus()">继续编辑</button>
          <button type="button" class="gov-btn-ghost" :disabled="manualEditSaving" @click="emit('close-manual-edit')">放弃修改并关闭</button>
        </div>
        <form class="gov-edit-form manual-fields" @submit.prevent="submitManualEdit">
          <details v-if="editAlbumContext && corrections">
            <summary>合并 / 拆分版本 · {{ groupName==='@solo'?'独立展示':groupName||'自动分组' }}</summary>
            <p>在要合并的每个发行版填写相同组名。只折叠专辑墙，保留各版曲目和文件。</p>
            <input v-model="groupName" class="gov-search-input" type="text" maxlength="160" placeholder="艺人 · 作品名" />
            <div class="manual-tabs">
              <button type="button" class="gov-btn-subtle" :disabled="!groupName.trim()||groupName==='@solo'" @click="saveGrouping(groupName.trim())">合并到此组</button>
              <button type="button" class="gov-btn-subtle" @click="saveGrouping('@solo')">拆分为独立专辑</button>
              <button type="button" class="gov-btn-subtle" @click="saveGrouping('')">恢复自动分组</button>
            </div>
          </details>
          <label v-if="editAlbumContext && corrections && corrections.tracks.value.length" class="gov-edit-field">当前曲目
            <select class="gov-search-input" :value="manualEditTarget.trackId" @change="corrections.open('info',($event.target as HTMLSelectElement).value,editAlbumContext,corrections.tracks.value)">
              <option v-for="tr in corrections.tracks.value" :key="tr.id" :value="tr.id">{{ tr.title }}</option>
            </select>
          </label>
          <div v-if="corrections" class="manual-tabs">
            <button v-if="quickMode && corrections.chinese.value" type="button" class="gov-btn-subtle" @click="correctChinese">华语转简体 · 预览</button>
            <button type="button" class="gov-btn-ghost" :disabled="manualEditSaving || corrections.pending.value" @click="hideTrack">{{ confirmHide?'确认隐藏此曲，保留文件':'隐藏异常轨' }}</button>
          </div>
          <label class="gov-edit-field">
            <span>曲名</span>
            <input v-model="editTitle" type="text" class="gov-search-input" placeholder="曲目标题" />
          </label>
          <label class="gov-edit-field">
            <span>艺人</span>
            <input v-model="editArtist" type="text" class="gov-search-input" placeholder="规范艺人名" />
          </label>
          <label class="gov-edit-field">
            <span>专辑</span>
            <input v-model="editAlbum" type="text" class="gov-search-input" placeholder="专辑名称" />
          </label>
          <label class="gov-edit-field">
            <span>主流派</span>
            <select v-model="editGenre" class="gov-search-input">
              <option value="">保留原分类</option>
              <option v-for="genre in PRIMARY_GENRE_CODES" :key="genre" :value="genre">{{ getPrimaryGenreLabel(genre) }}</option>
            </select>
          </label>
          <div class="gov-edit-row-2">
            <label class="gov-edit-field">
              <span>发行年份</span>
              <input v-model="editYear" type="text" inputmode="numeric" maxlength="4" class="gov-search-input" placeholder="如 1995（留空清除）" />
            </label>
            <label class="gov-edit-field">
              <span>发烧版本徽章</span>
              <input v-model="editEditionLabel" type="text" class="gov-search-input" placeholder="如 香港限量黑胶 / 24K金碟" />
            </label>
          </div>
          <label class="gov-edit-field">
            <span>曲目角色</span>
            <select v-model="editRole" class="gov-search-input">
              <option value="playable_track">日常单曲（参与浏览与推荐）</option>
              <option value="whole_disc_master">整轨母带（保留给录音模块，日常推荐隐藏）</option>
            </select>
          </label>
          <label v-if="editAlbumContext && corrections && corrections.tracks.value.length>1" class="gov-overwrite-toggle">
            <input type="checkbox" v-model="applyAlbum" />将改动的专辑名、年份和版次应用到这版已加载的 {{ corrections.tracks.value.length }} 首，仅在 Mousa 内生效
          </label>
          <label class="gov-overwrite-toggle"><input v-model="syncTags" type="checkbox" :disabled="!sourceEnabled||manualEditSaving" /> 同步写回当前单曲标准标签（WAV / FLAC）· {{ writeHint }}</label>
          <footer class="gov-modal-foot">
            <button type="button" class="gov-btn-ghost" :disabled="manualEditSaving" @click="requestManualClose">取消</button>
            <button type="submit" class="gov-btn-primary" :disabled="manualEditSaving">
              {{ manualEditSaving ? '正在保存…' : syncTags ? '保存并同步本曲' : '保存修改（可撤回）' }}
            </button>
          </footer>
        </form>
      </div>
    </div>

    <!-- 弹窗 8：单曲歌词候选与私有保存 -->
    <LocalLyricsMatchDrawer v-if="lyricsTarget" :state="{status:'hidden',candidates:[],canRevoke:false}" @close="emit('close-lyrics-modal')">
      <div class="gov-modal is-wide manual-lyrics">
        <header class="gov-modal-head">
          <div>
            <p class="section-kicker">五路多源同步歌词检索（网易云 / QQ / 酷狗 / 酷我 / LRCLIB，默认安全存入私有歌词库）</p>
            <h3>{{ lyricsTarget.title || lyricsTarget.relativePath }}</h3>
            <p class="gov-modal-desc">{{ [lyricsTarget.artist, lyricsTarget.album, lyricsTarget.relativePath].filter(Boolean).join(' · ') }}</p>
          </div>
          <div class="gov-issue-actions">
            <button
              v-if="lyricsTarget.rootId && lyricsTarget.relativePath"
              type="button"
              class="gov-btn-ghost"
              @click="emit('reveal-in-finder', lyricsTarget)"
            >
              在访达中打开
            </button>
            <button type="button" class="gov-btn-ghost" :disabled="!!lyricsApplyingId" @click="emit('close-lyrics-modal')">关闭</button>
          </div>
        </header>
        <label class="gov-overwrite-toggle"><input v-model="syncLyrics" type="checkbox" :disabled="!sourceEnabled||!!lyricsApplyingId" /> 同步写回 .lrc 到原目录 · {{ writeHint }}</label>
        <form class="gov-cover-search-bar" @submit.prevent="emit('search-lyrics')">
          <input
            type="search"
            class="gov-search-input"
            :value="lyricsSearchQuery"
            placeholder="输入 歌手 歌名 检索同步歌词…"
            @input="emit('update:lyricsSearchQuery', ($event.target as HTMLInputElement).value)"
          />
          <button type="submit" class="gov-btn-primary" :disabled="lyricsSearching">
            {{ lyricsSearching ? '检索中…' : '搜索歌词' }}
          </button>
        </form>
        <p v-if="actionError" class="gov-banner is-error" role="alert">{{ actionError }}</p>
        <label class="gov-overwrite-toggle">
          <input
            type="checkbox"
            :checked="lyricsOverwriteExisting"
            @change="emit('update:lyricsOverwriteExisting', ($event.target as HTMLInputElement).checked)"
          />
          <span>允许替换 Mousa 中已保存的歌词。</span>
        </label>
        <div class="gov-modal-body">
          <div v-if="lyricsSearching" class="gov-empty-state">正在并发检索网易云 / QQ / 酷狗 / 酷我 / LRCLIB 同步歌词…</div>
          <div v-else-if="lyricsCandidates.length === 0" class="gov-empty-state">暂未找到匹配歌词，可调整关键词重试。</div>
          <div v-else class="gov-lyrics-cand-list">
            <div v-for="cand in lyricsCandidates" :key="cand.id" class="gov-lyrics-cand-card">
              <div class="gov-lyrics-cand-head">
                <div>
                  <strong>{{ cand.title }}</strong>
                  <small>
                    {{ cand.artist }}
                    <template v-if="cand.album"> · {{ cand.album }}</template>
                    <template v-if="cand.durationMs"> · {{ formatMs(cand.durationMs) }}</template>
                    <template v-if="cand.sourceLabel"> · {{ cand.sourceLabel }}</template>
                  </small>
                </div>
                <div class="gov-issue-actions">
                  <span class="gov-conf-badge" :class="cand.synced ? 'is-a' : 'is-b'">
                    {{ cand.synced ? '时间轴同步' : '纯文本' }}
                  </span>
                  <button
                    type="button"
                    class="gov-btn-primary"
                    :disabled="!!lyricsApplyingId || !cand.synced"
                    @click="emit('apply-lyrics', cand)"
                  >
                    {{ lyricsApplyingId === cand.id ? '写入中…' : !cand.synced ? '仅供预览' : syncLyrics ? '保存并同步' : '采纳此歌词' }}
                  </button>
                </div>
              </div>
              <pre class="gov-lyrics-preview">{{ cand.previewLines.join('\n') }}</pre>
            </div>
          </div>
        </div>
      </div>
    </LocalLyricsMatchDrawer>

    <!-- 弹窗 9：双机共享盘治理快照同步（M5 Ultra ↔ M2 Max） -->
    <div v-if="snapshotModalOpen" class="gov-modal-backdrop" role="dialog" aria-modal="true" @click.self="snapshotModalOpen = false">
      <div class="gov-modal">
        <header class="gov-modal-head">
          <div>
            <p class="section-kicker">双机协作同步 · 跨 SQLite Track ID 按相对路径自动重映射</p>
            <h3>双机共享盘治理快照同步</h3>
            <p class="gov-modal-desc">
              将本机全部乱码修复、艺人合并、WAV 标签、发烧版本徽章、首选版本锁定与 64KB 时长压缩导出为
              <code>.mousa-governance-snapshot.json.gz</code> 存入共享 NAS 根目录，另一台 Mac 一键导入即可完全同步。
            </p>
          </div>
          <button type="button" class="gov-btn-ghost" :disabled="snapshotSyncBusy" @click="snapshotModalOpen = false">关闭</button>
        </header>
        <p v-if="actionError" class="gov-banner is-error" role="alert">{{ actionError }}</p>
        <p v-if="actionNotice" class="gov-banner is-success" role="status">{{ actionNotice }}</p>
        <div v-if="lastSnapshotSync" class="gov-preview-stats">
          <span>快照路径：<strong>{{ lastSnapshotSync.filePath }}</strong></span>
          <span>叠加层：<strong>{{ lastSnapshotSync.overlaysCount.toLocaleString() }}</strong></span>
          <span>时长缓存：<strong>{{ lastSnapshotSync.durationsCount.toLocaleString() }}</strong></span>
          <span>首选版：<strong>{{ lastSnapshotSync.primaryEditionsCount }}</strong></span>
        </div>
        <footer class="gov-modal-foot">
          <button type="button" class="gov-btn-primary" :disabled="snapshotSyncBusy" @click="emit('export-snapshot')">
            {{ snapshotSyncBusy ? '处理中…' : '导出治理快照到共享盘' }}
          </button>
          <button type="button" class="gov-btn-subtle" :disabled="snapshotSyncBusy" @click="emit('import-snapshot')">
            {{ snapshotSyncBusy ? '处理中…' : '从共享盘导入治理快照' }}
          </button>
        </footer>
      </div>
    </div>
    </Teleport>
  </section>
</template>

<style scoped>
.quick-correction { display:contents; }
.gov-modal-backdrop { z-index:17000; }
.manual-fields,.gov-modal { min-height:0; overflow:auto; overscroll-behavior:contain; }
.manual-lyrics.gov-modal { width:100%; height:100%; max-height:100%; }
.manual-tabs { display:flex; gap:10px; align-items:center; flex-wrap:wrap; margin-block:8px; font-size:13px; }
.manual-tabs [aria-pressed=true] { background:var(--mb-accent);color:white; }
.manual-tabs details { max-width:100%; overflow-wrap:anywhere; }

.gov-sacd-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  margin-bottom: 10px;
  border-radius: 10px;
  background: var(--mb-surface-subtle, rgba(128, 128, 128, 0.06));
}
.gov-card-live-meta {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 4px 0 8px;
}
.gov-card-live-text {
  display: block;
  font-size: 11.5px;
  line-height: 1.4;
  color: var(--mb-text-muted, rgba(255, 255, 255, 0.65));
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.gov-card-hint-warn {
  display: inline-block;
  margin-top: 4px;
  font-size: 11.5px;
  color: var(--mb-warn-text, #f5b971);
}

/* ── 媒体处理中心 3 段式状态看板样式 ── */
.mpc-overview {
  display: grid;
  gap: 18px;
  padding: 22px 24px;
  border-radius: 20px;
  border: 1px solid var(--mb-glass-border, rgba(255, 255, 255, 0.1));
  background: var(--mb-glass-clear, rgba(255, 255, 255, 0.04));
  backdrop-filter: blur(16px) saturate(140%);
}
.mpc-overview.is-good {
  border-color: rgba(34, 197, 94, 0.35);
}
.mpc-overview.is-running {
  border-color: rgba(59, 130, 246, 0.42);
}
.mpc-overview-top {
  display: flex;
  align-items: center;
  gap: 20px;
  flex-wrap: wrap;
}
.mpc-overview-copy {
  flex: 1 1 320px;
  min-width: 0;
  display: grid;
  gap: 6px;
}
.mpc-title-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
}
.mpc-title-row h2 {
  margin: 0;
  font-size: 24px;
  letter-spacing: -0.02em;
}
.mpc-status-pill {
  display: inline-flex;
  align-items: center;
  padding: 3px 10px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 650;
  background: rgba(148, 163, 184, 0.16);
}
.mpc-status-pill.is-good {
  background: rgba(34, 197, 94, 0.18);
  color: #4ade80;
}
.mpc-status-pill.is-running {
  background: rgba(59, 130, 246, 0.2);
  color: #60a5fa;
}
.mpc-status-pill.is-warn {
  background: rgba(245, 158, 11, 0.2);
  color: #fbbf24;
}
.mpc-status-pill.is-alert {
  background: rgba(239, 68, 68, 0.2);
  color: #f87171;
}
.mpc-verdict {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
}
.mpc-subcopy {
  margin: 0;
  font-size: 12.5px;
  color: var(--mb-text-secondary, rgba(255, 255, 255, 0.68));
  line-height: 1.5;
}
.mpc-coverage-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
  padding-top: 14px;
  border-top: 1px solid var(--mb-divider, rgba(255, 255, 255, 0.08));
}
@media (max-width: 820px) {
  .mpc-coverage-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
.mpc-cov-item {
  display: grid;
  gap: 6px;
  padding: 10px 12px;
  border-radius: 12px;
  background: rgba(128, 128, 128, 0.07);
  transition: background 150ms ease, border-color 150ms ease;
  border: 1px solid transparent;
}
.mpc-cov-item.is-clickable {
  cursor: pointer;
}
.mpc-cov-item.is-clickable:hover {
  background: rgba(128, 128, 128, 0.13);
  border-color: var(--mb-glass-border, rgba(255, 255, 255, 0.16));
}
.mpc-cov-head {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 8px;
  font-size: 12px;
}
.mpc-cov-head strong {
  font-variant-numeric: tabular-nums;
  font-size: 12.5px;
}
.mpc-cov-head strong.is-ok { color: #4ade80; }
.mpc-cov-head strong.is-warn { color: #fbbf24; }
.mpc-cov-bar {
  height: 5px;
  border-radius: 999px;
  background: rgba(148, 163, 184, 0.2);
  overflow: hidden;
}
.mpc-cov-fill {
  height: 100%;
  border-radius: 999px;
  transition: width 260ms ease;
}
.mpc-cov-fill.is-ok { background: #22c55e; }
.mpc-cov-fill.is-running { background: #3b82f6; }
.mpc-cov-fill.is-warn { background: #f59e0b; }
.mpc-cov-item small {
  font-size: 11px;
  color: var(--mb-text-secondary, rgba(255, 255, 255, 0.62));
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.mpc-section {
  display: grid;
  gap: 14px;
  padding: 20px 22px;
  border-radius: 18px;
  border: 1px solid var(--mb-glass-border, rgba(255, 255, 255, 0.09));
  background: var(--mb-glass-clear, rgba(255, 255, 255, 0.03));
}
.mpc-section-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 14px;
  flex-wrap: wrap;
}
.mpc-section-head h3 {
  margin: 0 0 4px;
  font-size: 16px;
}
.mpc-section-head p {
  margin: 0;
  font-size: 12.5px;
  color: var(--mb-text-secondary, rgba(255, 255, 255, 0.66));
}
.mpc-yield-inline {
  color: #60a5fa;
}
.mpc-all-clear {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 16px 18px;
  border-radius: 14px;
  border: 1px solid rgba(34, 197, 94, 0.3);
  background: rgba(34, 197, 94, 0.09);
}
.mpc-all-clear strong {
  color: #4ade80;
  font-size: 14px;
}
.mpc-all-clear span {
  font-size: 12.5px;
  color: var(--mb-text-secondary, rgba(255, 255, 255, 0.72));
}
.mpc-group-block {
  display: grid;
  gap: 10px;
}
.mpc-group-label {
  margin: 0;
  font-size: 12px;
  font-weight: 650;
  letter-spacing: 0.02em;
  color: var(--mb-text-secondary, rgba(255, 255, 255, 0.72));
}
.mpc-action-list {
  display: grid;
  gap: 10px;
}
.mpc-action-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  padding: 14px 16px;
  border-radius: 14px;
  border: 1px solid var(--mb-glass-border, rgba(255, 255, 255, 0.09));
  background: rgba(128, 128, 128, 0.06);
}
.mpc-action-row.is-alert {
  border-color: rgba(239, 68, 68, 0.35);
}
.mpc-action-info {
  flex: 1 1 320px;
  min-width: 0;
  display: grid;
  gap: 4px;
}
.mpc-action-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.mpc-action-info strong {
  font-size: 14.5px;
}
.mpc-action-info p {
  margin: 0;
  font-size: 12px;
  color: var(--mb-text-secondary, rgba(255, 255, 255, 0.66));
  line-height: 1.45;
}
.mpc-action-btns {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.mpc-pipeline-grid {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 10px;
}
.mpc-stage-card {
  display: grid;
  gap: 5px;
  padding: 12px 14px;
  border-radius: 13px;
  border: 1px solid var(--mb-glass-border, rgba(255, 255, 255, 0.08));
  background: rgba(128, 128, 128, 0.05);
  transition: background 150ms ease, border-color 150ms ease;
}
.mpc-stage-card.is-clickable {
  cursor: pointer;
}
.mpc-stage-card.is-clickable:hover {
  background: rgba(128, 128, 128, 0.11);
  border-color: var(--mb-glass-border, rgba(255, 255, 255, 0.2));
}
.mpc-stage-card.is-running {
  border-color: rgba(59, 130, 246, 0.45);
  background: rgba(59, 130, 246, 0.08);
}
.mpc-stage-card.is-completed,
.mpc-stage-card.is-skipped {
  border-color: rgba(34, 197, 94, 0.25);
}
.mpc-stage-top {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 11px;
}
.mpc-stage-num {
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  opacity: 0.7;
}
.mpc-stage-scope {
  color: var(--mb-text-secondary, rgba(255, 255, 255, 0.58));
}
.mpc-stage-badge {
  margin-left: auto;
  padding: 2px 7px;
  border-radius: 999px;
  font-weight: 650;
  background: rgba(148, 163, 184, 0.16);
}
.mpc-stage-badge.is-completed,
.mpc-stage-badge.is-skipped {
  background: rgba(34, 197, 94, 0.16);
  color: #4ade80;
}
.mpc-stage-badge.is-running {
  background: rgba(59, 130, 246, 0.2);
  color: #60a5fa;
}
.mpc-stage-badge.is-error {
  background: rgba(239, 68, 68, 0.2);
  color: #f87171;
}
.mpc-stage-card strong {
  font-size: 13.5px;
}
.mpc-stage-card p {
  margin: 0;
  font-size: 11.5px;
  color: var(--mb-text-secondary, rgba(255, 255, 255, 0.64));
  line-height: 1.4;
}

.mpc-drawer {
  border: 1px solid var(--mb-glass-border, rgba(255, 255, 255, 0.08));
  border-radius: 14px;
  background: rgba(128, 128, 128, 0.04);
  overflow: hidden;
}
.mpc-drawer > summary {
  padding: 13px 16px;
  cursor: pointer;
  list-style: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.mpc-drawer > summary::-webkit-details-marker {
  display: none;
}
.mpc-drawer > summary span {
  display: grid;
  gap: 2px;
}
.mpc-drawer > summary small {
  font-size: 11.5px;
  color: var(--mb-text-secondary, rgba(255, 255, 255, 0.6));
}
.mpc-drawer-body {
  padding: 0 16px 16px;
}
.mpc-tools-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.mpc-web-cover-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 10px;
  font-size: 12px;
  color: var(--mb-text-secondary, rgba(255, 255, 255, 0.72));
}
.mpc-web-hint {
  color: #4ade80;
  font-size: 11.5px;
}
</style>
