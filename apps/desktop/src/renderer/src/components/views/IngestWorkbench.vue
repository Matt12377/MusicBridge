<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { ingestCategories, type InboxSource, type IngestDecision, type IngestFolderItem, type IngestOptions, type Category, type IngestReport } from '../../../../shared/ingest.js'
import { simplify } from '../../../../shared/ingest-simplify.js'
import type { LibraryGovernanceIngestRecognitionResult, LibraryGovernanceRecognitionCandidateItem, LibraryGovernanceReleaseRecognitionState } from '@music-bridge/contracts'
import SidebarIcon from '../sidebar/SidebarIcon.vue'

const api = window.mousaIngest
const source = ref<InboxSource>('cache')
const folders = ref<IngestFolderItem[]>([])
const filterText = ref('')
const hideImported = ref(false)
const category = ref<Category>('华语')
const report = ref<IngestReport>()
let original:IngestReport|undefined
const edits = ref<IngestOptions>()
const decision = reactive<IngestDecision>({acceptWarnings:false,newEdition:false,distinctArtist:false})
const phase = ref('')
const notice = ref('')
const error = ref('')
const offline = ref(false)
const retry = ref(false)
const hovered = ref(false)
const busy = ref(false)
const recognition = ref<LibraryGovernanceIngestRecognitionResult | null>(null)
const recognitionNotice = ref('')
type IngestAdoptField = 'tracks' | 'album' | 'artist' | 'year' | 'edition'
const ingestCandFieldPrefs = ref<Record<string, Record<IngestAdoptField, boolean>>>({})
function ingestCandKey(cand: LibraryGovernanceRecognitionCandidateItem): string {
  return `${cand.source}:${cand.externalReleaseId}`
}
function isExactIngestCandidate(cand: LibraryGovernanceRecognitionCandidateItem): boolean {
  const r = recognition.value
  return Boolean(
    r &&
      r.state === 'exact_edition' &&
      !r.partialFailure &&
      cand.evidenceTier === 'strong' &&
      r.selected?.source === cand.source &&
      r.selected?.externalReleaseId === cand.externalReleaseId &&
      !(cand.softConflicts ?? []).some((s) => s.startsWith('pressing_')),
  )
}
function getIngestCandFields(cand: LibraryGovernanceRecognitionCandidateItem): Record<IngestAdoptField, boolean> {
  const key = ingestCandKey(cand)
  if (!ingestCandFieldPrefs.value[key]) {
    const exact = isExactIngestCandidate(cand)
    const curAlbum = edits.value?.album.trim() ?? ''
    const curArtist = edits.value?.artist.trim() ?? ''
    const curYear = edits.value?.year.trim() ?? ''
    const curEdition = edits.value?.edition.trim() ?? ''
    const candYearStr = cand.year ? String(cand.year) : ''
    // 3.2: 与存量识别工作台共用保守字段策略——发行组/冲突/弱源默认仅补缺失，绝不悄悄覆写本地已有年份与版次！
    ingestCandFieldPrefs.value[key] = {
      tracks: true,
      album: exact || !curAlbum,
      artist: exact || !curArtist,
      year: Boolean(candYearStr) && (!curYear || (exact && curYear === candYearStr)),
      edition: Boolean(cand.editionLabel) && !curEdition && exact,
    }
  }
  return ingestCandFieldPrefs.value[key]!
}
function selectedIngestFieldsCount(cand: LibraryGovernanceRecognitionCandidateItem): number {
  const prefs = getIngestCandFields(cand)
  let count = 0
  if (prefs.tracks) count += 1
  if (!isPartialIngestCoverage.value) {
    if (prefs.album && cand.title) count += 1
    if (prefs.artist && cand.artist) count += 1
    if (prefs.year && cand.year) count += 1
    if (prefs.edition && cand.editionLabel && cand.evidenceTier === 'strong') count += 1
  }
  return count
}
function safeArtworkUrl(url?: string): string | null {
  if (!url) return null
  // 严格匹配桌面安全策略（img-src 'self' blob: data: https://*.music.126.net），绝不加载未经主进程代取的外部图链
  if (/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/u.test(url)) {
    return url
  }
  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.port && /(?:^|\.)music\.126\.net$/iu.test(parsed.hostname)) {
      return parsed.toString()
    }
    return null
  } catch {
    return null
  }
}
const recognitionStateLabels: Record<LibraryGovernanceReleaseRecognitionState, string> = {
  exact_edition: '精确版次',
  release_group: '发行组',
  local_curated: '华语弱补全',
  conflict_pending: '冲突待拍板',
  independent_local: '独立本地版',
  unmatched: '未收录',
}
const recognitionSourceLabels: Record<LibraryGovernanceRecognitionCandidateItem['source'], string> = {
  musicbrainz: 'MusicBrainz',
  discogs: 'Discogs',
  acoustid: 'AcoustID',
  netease: '网易云',
  itunes: 'iTunes',
}
const isPartialIngestCoverage = computed(() => {
  const r = recognition.value
  if (!r) return false
  return (r.totalUnits ?? 1) > 1 || (r.uncoveredTrackIds?.length ?? 0) > 0
})
function normalizeAdoptedText(value: string): string {
  return edits.value?.category === '华语' ? simplify(value) : value
}
const showLossy = computed(()=>report.value?.tracks.some(t => /^(MP3|M4A)/u.test(t.format)))
const importedCount = computed(()=>folders.value.filter(f => Boolean(f.importedTarget)).length)
const pendingCount = computed(()=>folders.value.length - importedCount.value)
const visibleFolders = computed(()=>{
  const q = filterText.value.trim().toLowerCase()
  const filtered = folders.value.filter(f => {
    if (hideImported.value && f.importedTarget) return false
    if (!q) return true
    return f.name.toLowerCase().includes(q) || (f.importedTarget?.toLowerCase().includes(q) ?? false)
  })
  return filtered.sort((a, b) => Number(Boolean(a.importedTarget)) - Number(Boolean(b.importedTarget)) || a.name.localeCompare(b.name))
})
const ready = computed(()=>{
  const d=report.value
  return !busy.value && !retry.value && d?.prepared && !d.red.length && (!d.yellow.length||decision.acceptWarnings)
    && (!d.editions.length||decision.newEdition)&&(!d.artists.length||decision.distinctArtist)
})
let listing=false
let watchId=0
let stopDrop:(()=>void)|undefined
let pending=0
function formatDuration(seconds: number): string {
  if (!seconds || !Number.isFinite(seconds)) return ''
  const s = Math.round(seconds)
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}
async function refresh(){
  if(!api||busy.value||listing||report.value)return
  listing=true
  try{ retry.value=await api.pendingScan();folders.value=await api.list(source.value);offline.value=false }
  catch {offline.value=true;folders.value=[]}
  finally {listing=false}
}
function switchSource(next: InboxSource) {
  if (busy.value || source.value === next) return
  source.value = next
  filterText.value = ''
  void refresh()
}
function clone<T>(input:T):T {return JSON.parse(JSON.stringify(input))}
function resetDecision(){decision.acceptWarnings=false;decision.newEdition=false;decision.distinctArtist=false}
async function run(label:string,action:()=>Promise<void>){
  if(!api||busy.value)return
  error.value='';notice.value='';phase.value=label;busy.value=true
  pending=window.setInterval(()=>void api.progress().then(t=>{if(t&&busy.value)phase.value=t}).catch(()=>{}),650)
  try {await action()}
  catch (e) { error.value=e instanceof Error ? e.message.replace(/^.*?Error: /u,'') : '操作未完成，请刷新后重试。' }
  finally {window.clearInterval(pending);busy.value=false;phase.value='';if(!report.value)void refresh()}
}
function load(ticket?:string,drop=false){
  return run('正在检查专辑',async()=>{
    const r=await (ticket ? drop?api!.drop(ticket,category.value):api!.open(ticket,category.value) : api!.choose(category.value))
    if(!r)return
    recognition.value=null
    recognitionNotice.value=''
    ingestCandFieldPrefs.value={}
    original=clone(r);report.value=r;edits.value=clone(r.options);resetDecision()
    // 2.3 场景：选中专辑后自动衔接只读多源发行识别预检（失败或离线明确给出温和状态提示，不阻断入库）
    if (!r.prepared && api?.recognize) {
      phase.value='正在自动提取 CUE / 抓轨日志并核对多源发行'
      try {
        recognition.value = await api.recognize(r.id)
      } catch (recErr) {
        recognitionNotice.value =
          recErr instanceof Error && recErr.message
            ? `自动多源识别暂未完成（${recErr.message.replace(/^.*?Error: /u, '')}），已保留本地预检结果，可点击右侧重试。`
            : '自动多源识别暂不可用，已保留本地预检结果，可点击右侧重试。'
      }
    }
  })
}
function reset(){
  report.value=undefined;original=undefined;edits.value=undefined;recognition.value=null;recognitionNotice.value='';ingestCandFieldPrefs.value={};error.value='';notice.value=''
  void refresh()
}
function runRecognition(){
  if(!report.value||!api?.recognize)return
  const id=report.value.id
  return run('正在提取 CUE / 抓轨日志并匹配多源发行',async()=>{
    recognitionNotice.value=''
    ingestCandFieldPrefs.value={}
    recognition.value=await api.recognize!(id)
    const partialNote = recognition.value.partialFailure ? '（部分强源暂不可用，已保守降级）' : ''
    if (recognition.value.selected) {
      const exact = isExactIngestCandidate(recognition.value.selected)
      const btnName = exact ? '按所选采用此版' : '仅补缺失/按所选填入'
      notice.value=`已匹配发行候选（${recognitionSourceLabels[recognition.value.selected.source] ?? recognition.value.selected.source} · ${normalizeAdoptedText(recognition.value.selected.title)}），请核对勾选字段后点击「${btnName}」${partialNote}。`
    } else if (recognition.value.candidates.length) {
      notice.value=`找到 ${recognition.value.candidates.length} 个候选版次，存在结构或证据差异需人工核对${partialNote}。`
    } else {
      notice.value=`未在外部源找到可确认匹配，已保留本地提取的标签${partialNote}。`
    }
  })
}
function applyRecognitionCandidate(cand:LibraryGovernanceRecognitionCandidateItem){
  if(!edits.value)return
  if (cand.hardConflicts.length > 0) {
    error.value='该候选存在硬冲突，不能直接采用。'
    return
  }
  const prefs = getIngestCandFields(cand)
  if (selectedIngestFieldsCount(cand) === 0) {
    error.value='请至少勾选一个需要填入的字段。'
    return
  }
  const partialCoverage = isPartialIngestCoverage.value
  const isWeak = cand.evidenceTier === 'weak'
  const isExact = isExactIngestCandidate(cand)
  const changedFields: string[] = []
  if (!partialCoverage) {
    if (prefs.album && cand.title) {
      const next = normalizeAdoptedText(cand.title)
      if (next !== edits.value.album) {
        edits.value.album = next
        changedFields.push('专辑名')
      }
    }
    if (prefs.artist && cand.artist) {
      const next = normalizeAdoptedText(cand.artist)
      if (next !== edits.value.artist) {
        edits.value.artist = next
        changedFields.push('艺人')
      }
    }
    if (prefs.year && cand.year && cand.year>=1900 && cand.year<=2100) {
      const next = String(cand.year)
      if (next !== edits.value.year) {
        edits.value.year = next
        changedFields.push(`年份(${next})`)
      }
    }
    // 弱源严禁覆盖版次字段；强源仅在勾选版次时写入
    if (!isWeak && prefs.edition && cand.editionLabel) {
      const next = normalizeAdoptedText(cand.editionLabel)
      if (next !== edits.value.edition) {
        edits.value.edition = next
        changedFields.push('版次')
      }
    }
    if (recognition.value?.isClassical && recognition.value.classicalComposer && !edits.value.composer) {
      edits.value.composer=normalizeAdoptedText(recognition.value.classicalComposer)
    }
  }
  const byId=new Map(cand.alignments.map(a=>[a.localTrackId,a]))
  let updatedTracks=0
  if (prefs.tracks) {
    for (const track of edits.value.tracks) {
      const al=byId.get(String(track.id))
      if (!al) continue
      // 非精确实体版（弱源/发行组/待确认）对曲目也默认优先保留本地已有曲名，仅补缺失/占位曲名
      const trackOnlyFillMissing = !isExact
      if (al.externalTitle && (!trackOnlyFillMissing || !track.title.trim() || /^(?:track\s*\d+|音轨\s*\d+|\d{1,2})$/iu.test(track.title.trim()))) {
        const nextTitle = normalizeAdoptedText(al.externalTitle)
        if (nextTitle !== track.title) {
          track.title = nextTitle
          updatedTracks += 1
        }
      }
      if (al.externalArtist && (!trackOnlyFillMissing || !track.artist.trim())) {
        track.artist = normalizeAdoptedText(al.externalArtist)
      }
    }
  }
  if (updatedTracks > 0) changedFields.push(`${updatedTracks} 首曲目`)
  notice.value=partialCoverage
    ? `检测到混合目录，已仅对匹配的 ${updatedTracks} 首音轨填入「${normalizeAdoptedText(cand.title)}」曲目信息，未覆写整目录专辑级字段。`
    : changedFields.length > 0
      ? `已按勾选字段将「${normalizeAdoptedText(cand.title)}」填入预检表单（变更：${changedFields.join('、')}），请核对后再执行标准化。`
      : `本地表单已有完整资料，本次勾选未改动任何字段（已保留原年份与版次）。`
}
function edit(){
  if(!original||!report.value)return
  report.value={...original,id:report.value.id};resetDecision();error.value=''
}
function prepare(supplement:boolean){
  if(!report.value||!edits.value)return
  const id=report.value.id,options=clone(edits.value)
  return run('在预检区生成标准副本',async()=>{
    report.value=await api!.prepare(id,options,supplement)
    resetDecision()
  })
}
function commit(){
  if(!report.value||!ready.value)return
  const id=report.value.id
  return run('正在入库',async()=>{
    const result=await api!.commit(id,clone(decision))
    reset()
    retry.value=!result.scanned
    notice.value=(result.scanned?'已入库，已启动增量扫描':'已入库，增量扫描尚未启动')+' · '+result.target
  })
}
function rescan(){
  return run('正在重试增量扫描',async()=>{
    retry.value=!await api!.retryScan()
    notice.value=retry.value?'暂时未能启动扫描，请稍后重试。':'增量扫描已启动。'
  })
}
onMounted(()=>{
  void refresh()
  watchId=window.setInterval(()=>void refresh(),10000)
  stopDrop=api?.onDrop(ticket=>{hovered.value=false;if(!busy.value&&!report.value)void load(ticket,true)})
})
onBeforeUnmount(()=>{window.clearInterval(watchId);window.clearInterval(pending);stopDrop?.()})
</script>

<template>
  <section class="ingest" aria-labelledby="gov-heading">
    <header class="line">
      <div class="grow">
        <h2 id="gov-heading">{{ report?.name || '新歌入库预检台' }}</h2>
        <p v-if="report">{{ report.options.category }} · {{ report.tracks.length }} 首 · {{ report.prepared?'标准副本已复验':'核对资料后生成标准副本' }}</p>
        <p v-else>默认直连 /Volumes/Cache/Album cache（原件不动，不用手动复制）；整轨 WAV/APE+CUE 自动无损分轨并保留整轨母带备份。</p>
      </div>
      <button v-if="report" type="button" :disabled="busy" @click="reset">返回预检区</button>
    </header>
    <p v-if="!api" role="alert">预检工具尚未加载，请重新打开媒体处理中心。</p>
    <p v-if="error" class="red hint" role="alert">{{ error }}</p>
    <div v-if="notice||retry" class="hint line" role="status">
      <span class="grow">{{ notice }}</span>
      <button v-if="retry" type="button" :disabled="busy" @click="rescan">重试上次入库的增量扫描</button>
    </div>
    <div v-if="busy" class="hint" role="status"><progress /> {{ phase }}</div>

    <template v-if="!report">
      <div class="line">
        <div class="source-tabs" role="tablist" aria-label="待入库来源">
          <button type="button" role="tab" :aria-selected="source==='cache'" :class="{active:source==='cache'}" :disabled="busy" @click="switchSource('cache')">Album cache（下载区 · 原件不动）</button>
          <button type="button" role="tab" :aria-selected="source==='nas'" :class="{active:source==='nas'}" :disabled="busy" @click="switchSource('nas')">_Mousa_Inbox（NAS 预检区）</button>
        </div>
        <label>目标分类
          <select v-model="category" :disabled="busy"><option v-for="c in ingestCategories" :key="c">{{ c }}</option></select>
        </label>
        <small>{{ category==='华语'?'预览简体中文标签和文件名':'保留原语种及姓名' }}</small>
      </div>
      <div v-if="offline" class="hint yellow">
        {{ source==='cache' ? '暂时无法读取 /Volumes/Cache/Album cache，请检查 NAS 的 Cache 卷挂载（或切换到 _Mousa_Inbox）。' : '预检区暂时无法读取，请检查 NAS 挂载和 _Mousa_Inbox 目录。' }}
      </div>
      <div class="line">
        <h3 class="grow">
          {{ source==='cache' ? 'Album cache' : '_Mousa_Inbox' }} · 待入库 {{ pendingCount }} 张<template v-if="importedCount"> · 已入库 {{ importedCount }} 张</template>
        </h3>
        <input v-if="folders.length>6" v-model="filterText" class="filter-input" type="search" placeholder="筛选专辑或艺人…" :disabled="busy" />
        <label v-if="importedCount" class="compact-check"><input v-model="hideImported" type="checkbox" :disabled="busy" /> 隐藏已入库</label>
        <button type="button" :disabled="busy||!api" @click="refresh">刷新</button>
      </div>
      <button v-for="f in visibleFolders" :key="f.id" type="button" class="folder line" :class="{imported:Boolean(f.importedTarget)}" :disabled="busy" @click="load(f.id)">
        <SidebarIcon name="disc"/>
        <span class="grow">
          <strong>{{ f.name }}</strong>
          <small v-if="f.importedTarget" class="imported-path">已入库 → {{ f.importedTarget }}</small>
        </span>
        <span :class="f.importedTarget ? 'green' : 'action-label'">{{ f.importedTarget ? '已入库 · 重新检查' : '开始预检' }}</span>
      </button>
      <p v-if="!visibleFolders.length&&!offline">
        {{ folders.length ? '当前筛选条件下没有待入库专辑。' : (source==='cache' ? '在 /Volumes/Cache/Album cache 下放入专辑即可直接预检。' : '在 NAS 的 _Mousa_Inbox 下放入一张专辑即可开始。') }}
      </p>
      <div data-mousa-ingest-drop class="drop" :class="{hovered}" @dragover.prevent="hovered=true" @dragleave="hovered=false">
        <SidebarIcon name="folder" :size="26"/>
        <strong>也可以直接拖入本机单张专辑文件夹</strong>
        <p>只读取原件，不移动本机文件；标准化与无损分轨在 NAS 暂存区完成。</p>
        <button type="button" :disabled="busy||!api" @click="load()">选择本机专辑文件夹</button>
      </div>
    </template>
    <template v-else-if="edits">
      <div class="summary">
        <details class="signals" :class="report.red.length?'red':'green'" :open="!!report.red.length">
          <summary>{{ report.red.length?'阻断 · '+report.red.length:'无阻断项' }}</summary>
          <ul><li v-for="r in report.red" :key="r">{{ r }}</li></ul>
        </details>
        <details class="signals yellow" :open="!!report.yellow.length">
          <summary>待补资料 · {{ report.yellow.length }}</summary>
          <ul><li v-for="r in report.yellow" :key="r">{{ r }}</li></ul>
        </details>
        <details class="signals blue" :open="!!(report.artists.length+report.editions.length)">
          <summary>查重提示 · {{ report.artists.length+report.editions.length }}</summary>
          <ul>
            <li v-for="r in report.editions" :key="r">已有专辑 · {{ r }}</li>
            <li v-for="r in report.artists" :key="r">近名艺人 · {{ r }}</li>
          </ul>
        </details>
      </div>
      <div v-if="report.notes.length" class="hint">
        <p v-for="n in report.notes" :key="n">{{ n }}</p>
      </div>
      <div v-if="!report.prepared && api?.recognize" class="hint rec-preflight">
        <div class="line">
          <div class="grow">
            <strong>多源发行识别（只读预检）</strong>
            <p v-if="!recognition && !recognitionNotice">提取 CUE / 抓轨 .log TOC DiscID、条码与曲目时长，比对 MusicBrainz / Discogs / 华语库自动补齐发行资料。</p>
            <p v-else-if="!recognition && recognitionNotice" class="rec-warn-line">{{ recognitionNotice }}</p>
            <p v-else-if="recognition">
              结果：
              <strong>
                {{
                  recognition.state === 'unmatched' && recognition.lookupStatus && ['rate_limited', 'unavailable', 'auth_error'].includes(recognition.lookupStatus)
                    ? '暂不可用 / 未开启联网（未完成外源核查）'
                    : (recognitionStateLabels[recognition.state] ?? recognition.state)
                }}
              </strong>
              <template v-if="recognition.selected && recognition.confidence > 0">
                · 推荐匹配度 {{ Math.round(recognition.confidence * 100) }}%<template v-if="recognition.state === 'release_group'">（仅定位到发行组，具体压盘版次待核实）</template>
              </template>
              <template v-else-if="recognition.state === 'conflict_pending'"> · 未自动采用（请核对下方候选相似度与冲突项）</template>
              <template v-if="recognition.hardEvidenceSummary.hasDiscId"> · DiscID {{ recognition.hardEvidenceSummary.musicBrainzDiscId }}</template>
              <template v-if="recognition.hardEvidenceSummary.barcodes.length"> · 条码 {{ recognition.hardEvidenceSummary.barcodes[0] }}</template>
              <template v-if="recognition.hardEvidenceSummary.catalogNumbers.length"> · 编号 {{ recognition.hardEvidenceSummary.catalogNumbers[0] }}</template>
              <template v-if="recognition.hardEvidenceSummary.ripLogCount"> · 抓轨日志 {{ recognition.hardEvidenceSummary.ripLogCount }} 份</template>
              <template v-if="recognition.isClassical"> · 古典作品</template>
              <template v-if="recognition.isCompilation"> · 合辑</template>
            </p>
            <p v-if="recognition?.partialFailure || (recognition?.lookupStatus && ['rate_limited', 'unavailable', 'auth_error'].includes(recognition.lookupStatus))" class="rec-warn-line">
              提示：部分外部数据源触发限流或暂不可用，识别结果已自动保守降级以防误判版次。
            </p>
            <p v-for="w in (recognition?.hardEvidenceSummary.cueSafetyWarnings ?? [])" :key="w" class="rec-warn-line">
              CUE 安全提示：{{ w }}
            </p>
            <p v-if="isPartialIngestCoverage && recognition" class="rec-warn-line">
              注意：检测到目录包含 {{ recognition.totalUnits ?? 2 }} 个独立专辑/版本单元，当前识别仅覆盖 {{ recognition.coveredTrackIds?.length ?? 0 }} / {{ report.tracks.length }} 首（其余 {{ recognition.uncoveredTrackIds?.length ?? 0 }} 首未覆盖）；采用时仅更新已匹配音轨，不覆写整目录专辑级字段。
            </p>
          </div>
          <button type="button" :disabled="busy" @click="runRecognition">
            {{ recognition ? '重新多源识别' : '多源发行识别' }}
          </button>
        </div>
        <div v-if="recognition?.candidates.length" class="rec-cand-list">
          <div v-for="cand in recognition.candidates.slice(0, 4)" :key="`${cand.source}:${cand.externalReleaseId}`" class="rec-cand-row line">
            <img
              v-if="safeArtworkUrl(cand.artworkUrl)"
              :src="safeArtworkUrl(cand.artworkUrl)!"
              alt="候选参考封面（请核对压盘一致）"
              width="52"
              height="52"
              referrerpolicy="no-referrer"
            />
            <div class="grow">
              <strong>{{ normalizeAdoptedText(cand.title) }}</strong> · {{ normalizeAdoptedText(cand.artist) }}
              <small>
                [{{ recognitionSourceLabels[cand.source] ?? cand.source }}{{ cand.evidenceTier === 'weak' ? '·弱补全' : isExactIngestCandidate(cand) ? '·精确版' : '·发行组参考' }} · 候选相似度 {{ Math.round(cand.score * 100) }}%<template v-if="cand.year"> · {{ cand.year }}</template><template v-if="cand.country"> · {{ cand.country }}</template><template v-if="cand.label"> · {{ cand.label }}</template><template v-if="cand.catalogNumber"> · {{ cand.catalogNumber }}</template><template v-if="cand.editionLabel"> · {{ cand.editionLabel }}</template><template v-if="cand.hardConflicts.length"> · 存在硬冲突</template>]
              </small>
              <p v-if="!cand.hardConflicts.length && ((edits.year.trim() && cand.year && edits.year.trim() !== String(cand.year)) || (edits.edition.trim() && cand.editionLabel && edits.edition.trim() !== normalizeAdoptedText(cand.editionLabel)))" class="rec-warn-line">
                <template v-if="edits.year.trim() && cand.year && edits.year.trim() !== String(cand.year)">
                  本地年份 {{ edits.year }} vs 候选 {{ cand.year }}（默认保留本地年份，勾选下方「年份」才会改写）。
                </template>
                <template v-if="edits.edition.trim() && cand.editionLabel && edits.edition.trim() !== normalizeAdoptedText(cand.editionLabel)">
                  本地版次「{{ edits.edition }}」vs 候选「{{ normalizeAdoptedText(cand.editionLabel) }}」（默认保留本地版次）。
                </template>
              </p>
              <div v-if="!cand.hardConflicts.length" class="line compact-check">
                <label><input v-model="getIngestCandFields(cand).tracks" type="checkbox" :disabled="busy" /><span>曲目资料</span></label>
                <template v-if="!isPartialIngestCoverage">
                  <label><input v-model="getIngestCandFields(cand).album" type="checkbox" :disabled="busy" /><span>专辑名</span></label>
                  <label><input v-model="getIngestCandFields(cand).artist" type="checkbox" :disabled="busy" /><span>艺人</span></label>
                  <label v-if="cand.year"><input v-model="getIngestCandFields(cand).year" type="checkbox" :disabled="busy" /><span>年份({{ cand.year }})</span></label>
                  <label v-if="cand.evidenceTier === 'strong' && cand.editionLabel"><input v-model="getIngestCandFields(cand).edition" type="checkbox" :disabled="busy" /><span>版次</span></label>
                </template>
              </div>
            </div>
            <button
              type="button"
              :disabled="busy || cand.hardConflicts.length > 0 || selectedIngestFieldsCount(cand) === 0"
              :title="cand.hardConflicts.length > 0 ? '该候选存在硬冲突，不能直接采用' : selectedIngestFieldsCount(cand) === 0 ? '请至少勾选一个填入字段' : undefined"
              @click="applyRecognitionCandidate(cand)"
            >
              {{ cand.hardConflicts.length > 0 ? '存在硬冲突' : selectedIngestFieldsCount(cand) === 0 ? '请勾选字段' : isExactIngestCandidate(cand) ? '按所选采用此版' : '仅补缺失/按所选填入' }}
            </button>
          </div>
        </div>
      </div>
      <div class="line">
        <img v-if="report.coverPreview" :src="report.coverPreview" alt="待入库主封面" width="106" height="106" />
        <fieldset v-if="!report.prepared" :disabled="busy" class="metadata grow">
          <label>专辑名<input v-model="edits.album" maxlength="200" /></label>
          <label>专辑艺人<input v-model="edits.artist" maxlength="160" placeholder="合辑用群星或 Various Artists" /></label>
          <label>发行年份<input v-model="edits.year" maxlength="4" placeholder="四位年份" /></label>
          <label>版次<input v-model="edits.edition" maxlength="80" placeholder="如香港首版" /></label>
          <label>流派<input v-model="edits.genre" maxlength="100" /></label>
          <label>作曲家<input v-model="edits.composer" maxlength="160" /></label>
        </fieldset>
        <div v-else class="grow">
          <h3>{{ report.options.album }} · {{ report.options.artist }}</h3>
          <p>将入库至 {{ report.target }}</p>
        </div>
      </div>
      <label v-if="showLossy&&!report.prepared"><input v-model="edits.rareLossy" type="checkbox" :disabled="busy"/> 已核实为绝版有损来源，无可用的无损版本</label>
      <details class="track-list" :open="!report.prepared">
        <summary>{{ report.prepared?'查看复验曲目与摘要':'核对曲序、歌名和演唱者' }}</summary>
        <div class="table-scroll">
          <table>
            <thead><tr><th>源文件</th><th>曲序</th><th>歌名</th><th>演唱者</th><th>规格及解码摘要</th></tr></thead>
            <tbody><tr v-for="t in report.tracks" :key="t.id">
              <td>{{ t.file }}</td>
              <td><span v-if="report.prepared">{{ report.options.tracks[t.id].number }}</span><input v-else v-model.number="edits.tracks[t.id].number" aria-label="曲序" type="number" min="1" max="999" :disabled="busy"/></td>
              <td><span v-if="report.prepared">{{ report.options.tracks[t.id].title }}</span><input v-else v-model="edits.tracks[t.id].title" aria-label="歌名" :disabled="busy"/></td>
              <td><span v-if="report.prepared">{{ report.options.tracks[t.id].artist }}</span><input v-else v-model="edits.tracks[t.id].artist" aria-label="演唱者" :disabled="busy"/></td>
              <td><small>{{ t.format }}<template v-if="t.duration"> · {{ formatDuration(t.duration) }}</template><br/>{{ t.sha }}</small></td>
            </tr></tbody>
          </table>
        </div>
      </details>
      <div v-if="!report.prepared">
        <p>统一标签和文件名，整轨 CUE 自动无损分轨为单曲 WAV 并保留同目录整轨母带备份（CDImage.wav + UTF-8 CUE），归档扫图与抓轨日志。联网补齐将自动匹配高清封面及同步歌词。</p>
        <div class="line actions">
          <button type="button" :disabled="busy" @click="prepare(false)">仅标准化</button>
          <button class="primary" type="button" :disabled="busy" @click="prepare(true)">标准化并补封面、歌词</button>
        </div>
      </div>
      <div v-else>
        <div class="decisions">
          <label v-if="report.yellow.length"><input v-model="decision.acceptWarnings" type="checkbox" :disabled="busy" /> 确认按现状放行待补资料</label>
          <label v-if="report.editions.length"><input v-model="decision.newEdition" type="checkbox" :disabled="busy" /> 核实为新版本，保留已有发行版本</label>
          <label v-if="report.artists.length"><input v-model="decision.distinctArtist" type="checkbox" :disabled="busy" /> 确认为独立艺人</label>
        </div>
        <div class="line actions">
          <button type="button" :disabled="busy" @click="edit">返回编辑</button>
          <button v-if="report.editions.length" type="button" :disabled="busy" @click="reset">跳过重复</button>
          <button class="primary" type="button" :disabled="!ready" @click="commit">标准入库</button>
        </div>
      </div>
    </template>
  </section>
</template>

<style scoped>
.ingest {
  --edge:var(--mb-glass-border, rgba(128,128,128,.24));
  --faint:var(--mb-text-secondary, currentColor);
  --active:var(--mb-accent,#cb453e);
  max-width:1140px;margin:0 auto;padding:16px 4px 130px;display:grid;gap:18px;
  overflow-wrap:anywhere;min-width:0;width:100%;font-size:14px;
}
h2,h3,p {margin:0}
h2 {font-size:24px;letter-spacing:-.03em}
h3 {font-size:16px}
p,small {color:var(--faint);line-height:1.6}
.grow {flex:1;min-width:0}
.line {display:flex;align-items:center;gap:12px;flex-wrap:wrap}
button, input, select {font:inherit;color:inherit;border:1px solid var(--edge);border-radius:9px;background:rgba(128,128,128,.06);padding:8px 12px}
button, summary {cursor:pointer;font-weight:600}
button:hover:not(:disabled), .hovered {background:color-mix(in srgb,var(--active) 9%, transparent)}
button:disabled {opacity:.55;cursor:default}
button.primary:not(:disabled) {color:white;background:var(--active);border-color:transparent}
label {display:flex;align-items:center;gap:8px}
.source-tabs {display:flex;gap:6px;flex-wrap:wrap}
.source-tabs button.active {color:white;background:var(--active);border-color:transparent}
.filter-input {width:210px;max-width:100%;padding:6px 10px}
.compact-check {font-size:13px;color:var(--faint)}
.actions {margin-top:16px;justify-content:flex-end}
.folder {text-align:left;width:100%;padding:14px 16px;border-radius:12px}
.folder strong {display:block;font-weight:600}
.folder.imported {opacity:.72}
.imported-path {display:block;font-size:12px;margin-top:2px}
.action-label {color:var(--active)}
.drop {display:grid;justify-items:center;gap:8px;padding:24px 12px;border:1.5px dashed var(--edge);border-radius:16px}
.drop strong {font-size:15px}
.summary {display:grid;gap:10px;grid-template-columns:repeat(auto-fit,minmax(min(220px,100%),1fr));align-items:start}
.hint,.signals {padding:12px 14px;border-radius:12px;background:color-mix(in srgb,currentColor 7%,transparent)}
.signals ul {max-height:140px;overflow:auto;margin:8px 0 0;padding-left:18px;font-size:13px;line-height:1.65}
.signals li {margin-bottom:5px}
.red {color:light-dark(#ad2e24,#ff9685)}
.yellow {color:light-dark(#885500,#e8bf66)}
.blue {color:light-dark(#1661a7,#80c0ff)}
.green {color:light-dark(#18724b,#6ad0a1)}
img {border-radius:10px;object-fit:cover}
.metadata {display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px;border:0;padding:0}
.metadata label {display:grid;gap:4px;font-size:13px}
input:not([type=checkbox]):not(.filter-input) {width:100%;min-width:0;box-sizing:border-box}
input[type=number] {max-width:72px}
table {border-collapse:collapse;width:100%;text-align:left;font-size:13px}
td,th {padding:7px 6px;border-bottom:1px solid var(--edge)}
td:first-child {max-width:225px}
td:last-child {min-width:116px}
.table-scroll {max-height:330px;overflow:auto}
.track-list summary {padding:10px 0}
.decisions {display:grid;gap:8px}
.rec-preflight {display:grid;gap:10px}
.rec-cand-list {display:grid;gap:6px;padding-top:6px;border-top:1px solid var(--edge)}
.rec-cand-row {padding:6px 8px;border-radius:8px;background:rgba(128,128,128,.06)}
.rec-warn-line {margin-top:4px;font-size:12.5px;color:light-dark(#9a5b00,#f5c369)}
</style>
