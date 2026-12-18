<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { ingestCategories, type InboxSource, type IngestDecision, type IngestFolderItem, type IngestOptions, type Category, type IngestReport } from '../../../../shared/ingest.js'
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
    original=clone(r);report.value=r;edits.value=clone(r.options);resetDecision()
  })
}
function reset(){
  report.value=undefined;original=undefined;edits.value=undefined;error.value='';notice.value=''
  void refresh()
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
</style>
