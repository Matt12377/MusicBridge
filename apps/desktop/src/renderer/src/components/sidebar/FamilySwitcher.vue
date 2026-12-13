<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue'

defineProps<{ expanded: boolean }>()
type Device = { id:string; name:string; epoch:number; member:string|null; revision:number; alias:string;
  model?:string; version?:string; build?:string; lastSeen?:number; pendingTransfer:boolean }
type Family = { current:string; members:{ id:string; name:string }[]; devices:Device[] }
type Command = {action:'read'} | {action:'select';id:string} | {action:'create';name:string}
  | {action:'rename';id:string;name:string}
  | {action:'alias';device:string;epoch:number;revision:number;name:string}
  | {action:'transfer';device:string;epoch:number;revision:number;previous:string;id:string;confirmed:true}
  | {action:'bind';device:string;epoch:number;id:string}

const api = (window as Window & { mousaFamily?: {manage:(request:Command)=>Promise<Family>} }).mousaFamily
const panel = ref<HTMLDialogElement>()
const state = ref<Family>()
const current = computed(() => state.value?.members.find(m=>m.id===state.value?.current))
const pending = computed(() => state.value?.devices.filter(d=>!d.member).length ?? 0)
const name = ref('')
const busy = ref(false)
const error = ref('')
const target = ref<Record<string,string>>({})
const editing = ref('')
const draft = ref('')
const transfer = ref('')
const memberName = (id?:string|null) => state.value?.members.find(m=>m.id===id)?.name
const seen = (timestamp:number) => new Date(timestamp).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})
function cancel() { editing.value=''; draft.value=''; transfer.value=''; error.value='' }
async function edit(key:string,value:string) {
  cancel()
  editing.value=key
  draft.value=value
  await nextTick()
  const input=panel.value?.querySelector<HTMLInputElement>('input[data-edit]')
  input?.focus()
  input?.select()
}
function choose(d:Device) {
  cancel()
  target.value[deviceKey(d)]=''
  transfer.value=deviceKey(d)
}
function move(d:Device) {
  const id=target.value[deviceKey(d)]
  if (id && d.member && id!==d.member)
    void manage({action:'transfer',device:d.id,epoch:d.epoch,revision:d.revision,previous:d.member,id,confirmed:true})
}
const deviceKey = (item:Device) => item.id + ':' + item.epoch
async function manage(request:Command, silent = false) {
  if (!api || busy.value) return
  busy.value = true
  if (!silent) error.value = ''
  let reloading = false
  try {
    state.value = await api.manage(request)
    if (!silent) cancel()
    const nextTargets: Record<string, string> = {}
    for (const d of state.value?.devices ?? []) {
      if (!d.member) nextTargets[deviceKey(d)] = ''
    }
    target.value = nextTargets
    if (request.action === 'create') name.value = ''
    // 重新建立当前窗口的个人内容和订阅，保留 Core、音乐库与后台任务。
    if (request.action === 'select') {
      reloading = true
      window.location.reload()
    }
  } catch {
    if (!silent) {
      error.value = request.action === 'create' || request.action === 'rename' ? '请使用不重复的名字，最多 32 个字符。家庭最多可有 16 人。'
        : request.action === 'transfer' ? '请刷新，核对最新归属和手机服务状态后再操作。'
        : '操作未完成，请刷新后再试。如刚重新配对，请核对设备。'
    }
  } finally {
    if (!reloading) busy.value = false
  }
}
function show() { cancel(); name.value=''; panel.value?.showModal(); void manage({action:'read'}) }
function onWindowFocus() {
  if (api && !busy.value && !panel.value?.open) void manage({ action: 'read' }, true)
}
onMounted(()=>{
  void manage({action:'read'})
  window.addEventListener('focus', onWindowFocus)
})
onUnmounted(()=>{
  window.removeEventListener('focus', onWindowFocus)
})
</script>

<template>
  <button v-if="api" class="family-trigger" :class="{ 'is-collapsed': !expanded }" type="button" title="家庭成员与配对设备" aria-haspopup="dialog" @click="show">
    <span class="portrait-wrap">
      <span class="portrait" aria-hidden="true">{{ Array.from(current?.name ?? '家')[0] }}</span>
      <span v-if="pending && !expanded" class="pending pending-dot" :aria-label="pending + ' 台设备待分配'">{{ pending }}</span>
    </span>
    <span v-if="expanded" class="member-name">{{ current?.name ?? '家庭成员' }}</span>
    <span v-if="pending && expanded" class="pending" :aria-label="pending + ' 台设备待分配'">{{ pending }}</span>
    <span v-if="expanded" aria-hidden="true">⌄</span>
    <span v-else class="visually-hidden">切换家庭成员</span>
  </button>
  <Teleport v-if="api" to="body">
    <dialog ref="panel" aria-labelledby="family-title" class="family-panel" @cancel="cancel">
      <header><h2 id="family-title">家庭成员</h2><button type="button" @click="panel?.close()">完成</button></header>
      <p>共用本地曲库、网易云曲库和家庭音响。每个人都有自己的红心、收藏、歌单和今日私藏。</p>
      <p v-if="error" role="alert">{{ error }}</p>
      <div v-for="m in state?.members" :key="m.id" class="person">
        <span class="portrait" aria-hidden="true">{{ Array.from(m.name)[0] }}</span>
        <form v-if="editing===m.id" class="inline" @submit.prevent="manage({action:'rename',id:m.id,name:draft})">
          <input v-model="draft" data-edit aria-label="账号名称" required maxlength="32" @keydown.esc.prevent.stop="cancel" />
          <button type="button" @click="cancel">取消</button>
          <button :disabled="busy || !draft.trim() || draft.trim()===m.name">保存</button>
        </form>
        <template v-else>
        <strong class="member-name" :title="m.name">{{ m.name }}</strong>
        <small v-if="m.id==='owner' && m.name!=='主账号'">主账号</small>
        <button v-if="state?.current==='owner'" type="button" class="plain" :aria-label="'修改'+m.name+'的名字'" :disabled="busy" @click="edit(m.id,m.name)">改名</button>
        <small v-if="m.id === state?.current">正在使用</small>
        <button v-else type="button" :disabled="busy" :aria-label="'切换到' + m.name" @click="manage({action:'select',id:m.id})">切换</button>
        </template>
      </div>
      <p>切换后，本地与网易云曲库保持可用，仅切换当前听众的红心、歌单与今日私藏。手机仍使用各自绑定的成员。</p>
      <template v-if="state?.current === 'owner'">
        <form @submit.prevent="manage({action:'create',name})">
          <input v-model="name" placeholder="新成员名字" aria-label="新成员名字" maxlength="32" required />
          <button type="submit" :disabled="busy || !name.trim()">添加成员</button>
        </form>
        <header><h3>配对设备</h3><button type="button" :disabled="busy" @click="manage({action:'read'})">刷新</button></header>
        <p v-if="!state.devices.length">请先在设置中开启手机连接、完成配对，然后刷新。</p>
        <article v-for="d in state.devices" :key="deviceKey(d)" class="device">
          <div class="device-line">
            <div class="identity">
              <strong>{{ d.name }}</strong> <small>· {{ d.id.slice(-5) }}</small>
              <div v-if="d.model || d.version" class="details">{{ [d.model!==d.name ? d.model : '', d.version && 'Mousa '+d.version+' ('+d.build+')'].filter(Boolean).join(' · ') }}</div>
              <div class="details">{{ d.lastSeen ? '最近通信 '+seen(d.lastSeen) : '尚无通信记录' }}</div>
            </div>
            <strong class="bound">{{ memberName(d.member) ?? '待分配' }}</strong>
          </div>
          <p v-if="d.pendingTransfer" class="waiting">等待手机确认归属。请在手机上打开新版 Mousa，确认前个人资料已锁定。</p>
          <form v-if="editing===deviceKey(d)" class="inline" @submit.prevent="manage({action:'alias',device:d.id,epoch:d.epoch,revision:d.revision,name:draft.trim()})">
            <input v-model="draft" data-edit placeholder="留空恢复设备名称" aria-label="设备备注" maxlength="32" @keydown.esc.prevent.stop="cancel" />
            <button type="button" @click="cancel">取消</button>
            <button :disabled="busy">保存</button>
          </form>
          <template v-else-if="!d.member || transfer===deviceKey(d)">
            <div class="device-line actions">
              <select v-model="target[deviceKey(d)]" :aria-label="d.name+' 的成员'">
                <option disabled value="">选择成员</option>
                <option v-for="m in state.members.filter(item=>item.id!==d.member)" :key="m.id" :value="m.id">{{ m.name }}</option>
              </select>
              <button v-if="!d.member" type="button" :disabled="busy || !target[deviceKey(d)]" @click="manage({action:'bind',device:d.id,epoch:d.epoch,id:target[deviceKey(d)]!})">绑定</button>
              <template v-else>
                <button type="button" :disabled="busy" @click="cancel">取消</button>
                <button type="button" :disabled="busy || !target[deviceKey(d)]" @click="move(d)">确认转交</button>
              </template>
            </div>
            <p v-if="d.member" class="warning">将 {{ d.name }} 从「{{ memberName(d.member) }}」转给「{{ memberName(target[deviceKey(d)]) ?? '请选择成员' }}」。仅更改设备归属，红心、收藏与个人歌单留在原成员。全部手机连接会短暂重启，请先停止播放并退出该手机上的 Mousa。</p>
          </template>
          <div v-else class="device-line actions">
            <button type="button" :disabled="busy" @click="edit(deviceKey(d),d.alias)">修改备注</button>
            <button type="button" :disabled="busy || state.members.length<2" @click="choose(d)">转交设备</button>
          </div>
        </article>
        <p v-if="state.devices.length">换人使用请先转交设备。刷新可查看最近通信时间和手机上报的版本。</p>
      </template>
      <p v-else-if="state">切回主账号可以添加成员和分配手机。</p>
    </dialog>
  </Teleport>
</template>

<style scoped>
.family-trigger,.person,.family-panel header,.family-panel form { display:flex; align-items:center; gap:10px; min-width:0; }
.family-trigger { flex:none; justify-content:center; cursor:pointer; font:inherit; font-size:13px; color:inherit; background:none; border:0; padding:5px 8px; margin:2px 0 6px; border-radius:10px; -webkit-app-region:no-drag; }
.family-trigger.is-collapsed { padding:4px; gap:0; }
.portrait-wrap { position:relative; display:inline-flex; align-items:center; justify-content:center; flex:none; }
.family-trigger:hover,.family-panel button:hover:enabled { background:#8882; }
.portrait,.pending { display:grid; place-items:center; background:#8882; border-radius:50%; width:24px; height:24px; font-weight:600; font-size:12px; }
.pending { color:white; background:#bb3148; width:18px; height:18px; }
.pending-dot { position:absolute; top:-4px; right:-5px; width:16px; height:16px; font-size:10px; }
.member-name { flex:1; text-align:left; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.visually-hidden { position:absolute; clip-path:inset(100%); width:1px; height:1px; }
.family-panel { box-sizing:border-box; width:min(520px,92vw); max-height:80vh; margin:auto; padding:24px; background:var(--mb-glass-strong, Canvas); color:var(--mb-text-primary, CanvasText); border:1px solid var(--mb-border-subtle, #8883); border-radius:20px; font-size:14px; box-shadow:0 20px 70px #0004; }
:global(:root[data-theme='dark']) .family-panel { color-scheme:dark; }
.family-panel::backdrop { background:#10121b60; }
.family-panel header { justify-content:space-between; }
.family-panel h2,.family-panel h3 { margin:0; }
.family-panel p { font-size:13px; opacity:.76; line-height:1.6; margin:10px 0 16px; }
.family-panel [role=alert] { color:var(--mb-accent,#dc3146); opacity:1; }
.family-panel form { margin:16px 0 22px; }
.family-panel input { flex:1; min-width:0; }
.family-panel button,.family-panel input,.family-panel select { font:inherit; border:1px solid #8884; background:#8881; border-radius:8px; color:inherit; padding:6px 11px; }
.family-panel select { max-width:44%; }
.family-panel button:disabled { opacity:.5; }
.person { min-height:46px; border-bottom:1px solid #8882; }
.person strong { max-width:60%; overflow-wrap:anywhere; }
.family-panel .inline,.device-line { display:flex; align-items:center; gap:8px; min-width:0; flex-wrap:wrap; }
.family-panel .inline { flex:1; margin:6px 0; }
.device { padding:14px 16px; margin-top:12px; border-radius:14px; background:#8881; border:1px solid #8882; }
.device-line { justify-content:space-between; }
.identity { min-width:0; flex:1; overflow-wrap:anywhere; }
.details,.device small,.person small { font-size:12px; opacity:.73; line-height:1.6; }
.bound { padding:4px 10px; border-radius:9px; background:#8882; max-width:42%; overflow-wrap:anywhere; }
.actions { justify-content:flex-end; margin-top:10px; }
.family-panel .plain { background:transparent; border-color:transparent; color:var(--mb-accent,#cd364e); }
.family-panel .waiting,.family-panel .warning { margin:9px 0; opacity:1; font-size:12px; }
.family-panel .warning { padding:10px; background:#bf800e19; border-radius:8px; }
.family-panel .inline input { flex:1 1 105px; }
.family-panel button { white-space:nowrap; }
.family-panel button:enabled { cursor:pointer; }
.family-panel button:enabled:hover { background:#8883; }
.family-panel button:focus-visible { outline:2px solid var(--mb-accent,#cd364e); }
</style>
