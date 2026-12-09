<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, ref, watch } from 'vue'
import SidebarIcon from '../sidebar/SidebarIcon.vue'
import AppearanceSettings from './AppearanceSettings.vue'
import CollectionReadonlySettings from './CollectionReadonlySettings.vue'
import LocalLibrarySettings from './LocalLibrarySettings.vue'
import LocalAiSettings from './LocalAiSettings.vue'
import AcousticEngineSettings from './AcousticEngineSettings.vue'
import type { LocalWorkbenchLibrary } from '../../composables/application/local-library-workbench/library.js'
import type { useLocalRelocationPlans } from '../../composables/application/useLocalRelocationPlans.js'
import type { useBackgroundEngines } from '../../composables/useBackgroundEngines.js'
import MobileConnectionSettings from './MobileConnectionSettings.vue'
const SourceWritesSettings = typeof window.musicBridge?.getLocalSourceWrites === 'function' ? defineAsyncComponent(() => import('./LocalSourceWritesSettings.vue')) : null
import RoonDisplaySettings from './RoonDisplaySettings.vue'
import type { AppInfo } from '../../../../preload/api.js'
import type { PlaybackQualityPreference, PublicAccountState, PublicAuthState, PublicRoonZone, RemoteCoreTunnelState } from '@music-bridge/contracts'
import { createSettingsNavigation, type SettingsCategory } from '../../composables/useSettingsNavigation.js'
import { zoneLifecycleLabel, type ZoneLifecycleStatus } from '../../zone-lifecycle.js'

const props = defineProps<{
  studioOpen?: boolean
  governanceOpen?: boolean
  focusEnginesNonce?: number
  backgroundEngines?: ReturnType<typeof useBackgroundEngines>
  workbenchLibrary?: LocalWorkbenchLibrary
  localRelocationSession?: ReturnType<typeof useLocalRelocationPlans>
  servicesState?: 'starting' | 'ready' | 'unavailable'
  appInfo: AppInfo | null
  authState: PublicAuthState
  accountState: PublicAccountState
  zones: readonly PublicRoonZone[]
  selectedZone?: PublicRoonZone
  roonStatus: string
  zoneStatus: ZoneLifecycleStatus
  selectedQuality: PlaybackQualityPreference
  authError: boolean
  accountError?: string | null
  remoteCoreState: RemoteCoreTunnelState
  remoteAutoStart: boolean
  remoteSshTarget: string
}>()

const emit = defineEmits<{
  updated: []
  'scan-observed': []
  'organize-library': []
  'open-governance': []
  'open-audio-dsp': []
  'close-studio': []
  'begin-login': []
  'cancel-login': []
  logout: []
  'refresh-account': []
  'update:selectedQuality': [quality: PlaybackQualityPreference]
  'select-zone': [zoneId: string]
  'refresh-zones': []
  diagnostics: []
  'start-remote-core': []
  'stop-remote-core': []
  'reconnect-remote-core': []
  'update:remote-auto-start': [value: boolean]
  'update:remote-ssh-target': [value: string]
}>()

const servicesReady = computed(() => (props.servicesState ?? 'ready') === 'ready')
const audioEngineAvailable = computed(() => typeof window !== 'undefined' && Boolean(window.musicBridgeAudio))
const servicesMessage = computed(() => props.servicesState === 'unavailable'
  ? '音乐服务暂不可用，已显示信息可能是上次状态。外观和应用信息仍可使用，也可以打开诊断。'
  : '音乐服务正在准备，此页会在就绪后自动更新。你可以先调整外观、查看应用信息或打开诊断。')
const settingsBuildMode = computed(() => props.appInfo?.buildMode ?? 'production')
const {
  activeCategory,
  selectCategory,
  onKeydown,
  visibleCategories,
} = createSettingsNavigation(settingsBuildMode)

watch(() => props.studioOpen || props.governanceOpen, open => { if (open) selectCategory('library') }, { immediate: true })
watch(() => props.focusEnginesNonce, nonce => { if (nonce) selectCategory('library') })
// 仅保留当前已准入页的表单；断连后切到另一页不能借用旧页资格挂载新查询者。
const admittedServiceCategory = ref<SettingsCategory | null>(null)
watch([servicesReady, activeCategory], ([ready, category]) => {
  if (ready) admittedServiceCategory.value = category
  else if (admittedServiceCategory.value !== category) admittedServiceCategory.value = null
}, { immediate: true, flush: 'sync' })
const servicesStarted = computed(() => admittedServiceCategory.value === activeCategory.value)

const categoryLabels: Record<SettingsCategory, string> = {
  application: '通用', library: '音乐库', playback: '播放', roon: '设备与连接', account: '账户', advanced: '高级',
}
const categoryDescriptions: Record<SettingsCategory, string> = {
  application: '外观与应用信息', library: '文件夹、扫描与资料整理', playback: '音质与歌词',
  roon: '播放设备与手机连接', account: '音乐服务与登录', advanced: '整理权限与故障排查',
}
const categoryIcons = { application: 'settings', library: 'collection', playback: 'play', roon: 'speaker', account: 'user', advanced: 'more' } as const
const librarySummary = computed(() => {
  if (!servicesReady.value) return props.servicesState === 'unavailable' ? '音乐库状态暂不可用' : '正在读取音乐库状态'
  const libraries = props.workbenchLibrary?.state.value?.libraries
  return libraries ? `${libraries.length} 个音乐库 · ${libraries.reduce((count, library) => count + library.totalAlbums, 0)} 张专辑` : '查看音乐库与扫描状态'
})
const advancedPanels = ref({ ai: false, source: false, inventory: false, remote: false })
const aiSettingsState = computed(() => props.workbenchLibrary?.originalNameSave?.value ? '待核对'
  : props.workbenchLibrary?.nameDirty?.value ? '未保存' : '')
function openAiSettings(): void { advancedPanels.value.ai = true; selectCategory('advanced') }
function toggleAdvanced(key: keyof typeof advancedPanels.value, event: Event): void {
  advancedPanels.value[key] = (event.currentTarget as HTMLDetailsElement).open
}

function acceptsPolling(state: PublicAuthState): boolean {
  return state.status === 'waiting' || state.status === 'scanned'
}

function accountStatusLabel(status: PublicAccountState['status'], authStatus: PublicAuthState['status']): string {
  if (authStatus === 'expired') return '登录已过期'
  if (status === 'unavailable' && authStatus === 'authorized') return '资料暂不可用 · 登录仍然有效'
  return { missing: '未登录', loading: '读取中', ready: '已连接', unavailable: '资料暂不可用' }[status]
}

function hideBrokenAvatar(event: Event): void {
  const image = event.currentTarget as HTMLImageElement
  image.hidden = true
}

function remoteStatusLabel(status: RemoteCoreTunnelState['status']): string {
  return {
    idle: '未启动',
    checking: '检查中',
    starting: '启动中',
    ready: '已就绪',
    reconnecting: '重连中',
    stopping: '停止中',
    disconnected: '已断开',
    failed: '失败',
  }[status]
}

function roonStatusLabel(status: string): string {
  return {
    ready: '已连接',
    paired: '已配对',
    discovering: '发现中',
    disconnected: '未连接',
    failed: '连接失败',
  }[status] ?? '状态待确认'
}

function paneId(category: SettingsCategory): string {
  return 'settings-pane-' + category
}

const loginItemSupported = ref(false)
const openAtLogin = ref(false)
const loginItemBusy = ref(false)
const loginItemError = ref('')

async function loadLoginItemSettings(): Promise<void> {
  if (typeof window.musicBridge?.getLoginItemSettings !== 'function') return
  try {
    const result = await window.musicBridge.getLoginItemSettings()
    loginItemSupported.value = result.supported
    openAtLogin.value = result.openAtLogin
    loginItemError.value = ''
  } catch {
    loginItemSupported.value = false
  }
}

async function toggleOpenAtLogin(event: Event): Promise<void> {
  if (loginItemBusy.value || typeof window.musicBridge?.setLoginItemSettings !== 'function') return
  const input = event.target as HTMLInputElement
  const next = input.checked
  loginItemBusy.value = true
  loginItemError.value = ''
  try {
    const result = await window.musicBridge.setLoginItemSettings(next)
    loginItemSupported.value = result.supported
    openAtLogin.value = result.openAtLogin
  } catch {
    input.checked = openAtLogin.value
    loginItemError.value = '开机自启动设置未能更新，请检查系统登录项权限。'
  } finally {
    loginItemBusy.value = false
  }
}

onMounted(() => {
  void loadLoginItemSettings()
})
</script>

<template>
  <section class="view view-settings settings-view settings-redesign" :class="{ 'settings-with-studio': props.studioOpen, 'settings-with-governance': props.governanceOpen }" aria-labelledby="settings-heading">
    <header v-if="!props.governanceOpen" class="settings-page-heading"><div><p class="section-kicker">Mousa</p><h2 id="settings-heading">设置</h2></div><span class="settings-version" v-if="props.appInfo">{{ props.appInfo.version }}<span v-if="settingsBuildMode === 'development'"> · 开发版</span></span></header>
    <div v-if="props.studioOpen" id="settings-pane-library" class="settings-studio" aria-label="音乐库的 CoverDrop 工作台">
      <button type="button" class="back-link" @click="emit('close-studio')">‹ 返回音乐库设置</button>
      <div class="settings-studio-content"><slot name="coverdrop" /></div>
    </div>
    <div v-else-if="props.governanceOpen" id="settings-pane-library" class="settings-governance-host" aria-label="音乐库的曲库治理中心">
      <slot name="governance" />
    </div>
    <div v-else class="settings-shell">
      <aside class="settings-navigation">
        <nav class="settings-category-tabs" role="tablist" aria-label="设置分类" aria-orientation="vertical" @keydown="onKeydown">
          <button v-for="category in visibleCategories" :id="'settings-tab-' + category" :key="category" type="button" role="tab"
            :data-settings-category="category" :aria-selected="activeCategory === category" :aria-controls="paneId(category)"
            :tabindex="activeCategory === category ? 0 : -1" :class="{ selected: activeCategory === category }" @click="selectCategory(category)">
            <span class="settings-nav-icon"><SidebarIcon :name="categoryIcons[category]" :size="17" /></span><span class="settings-nav-copy"><strong>{{ categoryLabels[category] }}</strong><small>{{ categoryDescriptions[category] }}</small></span>
          </button>
        </nav>
      </aside>
      <div class="settings-content">
        <header class="settings-pane-heading"><h3>{{ categoryLabels[activeCategory] }}</h3><p>{{ categoryDescriptions[activeCategory] }}</p></header>
        <p v-if="!servicesReady && activeCategory !== 'application'" id="settings-service-status" class="settings-note" role="status" data-settings-service-notice>{{ servicesMessage }}</p>
        <div v-if="aiSettingsState" class="settings-attention" role="status"><span>{{ aiSettingsState === '待核对' ? '智能整理配置的保存结果待核对。' : '智能整理配置还有未保存的更改。' }}</span><button type="button" class="text-button" @click="openAiSettings">查看设置</button></div>

        <div v-if="activeCategory === 'application'" id="settings-pane-application" class="settings-pane" role="tabpanel" aria-labelledby="settings-tab-application">
          <AppearanceSettings />
          <article v-if="loginItemSupported" class="settings-card settings-glass-panel">
            <div class="settings-row">
              <div class="settings-row-copy">
                <label class="settings-row-title" for="open-at-login-toggle">开机自动启动 Mousa</label>
                <p>登录系统后自动在后台启动，随时响应 Roon 与手机连接。关闭窗口后会在菜单栏保持运行。</p>
              </div>
              <input id="open-at-login-toggle" type="checkbox" :checked="openAtLogin" :disabled="loginItemBusy" @change="toggleOpenAtLogin" />
            </div>
            <p v-if="loginItemError" class="persistent-error" role="alert">{{ loginItemError }}</p>
          </article>
          <section class="settings-group" aria-label="音乐与设备">
            <h4 class="settings-group-title">音乐与设备</h4>
            <div class="settings-glass-panel settings-link-list">
              <button type="button" class="settings-destination" @click="selectCategory('library')"><span class="settings-destination-icon"><SidebarIcon name="collection" :size="20" /></span><span><strong>管理音乐库</strong><small>{{ librarySummary }}</small></span><SidebarIcon name="chevron-right" :size="15" /></button>
              <button type="button" class="settings-destination" @click="selectCategory('roon')"><span class="settings-destination-icon"><SidebarIcon name="speaker" :size="20" /></span><span><strong>连接播放设备</strong><small>{{ props.selectedZone?.displayName ?? '选择音响，或连接手机' }}</small></span><SidebarIcon name="chevron-right" :size="15" /></button>
            </div>
          </section>
          <article class="settings-card settings-glass-panel settings-about">
            <div class="settings-row"><div class="settings-row-copy"><h4>Mousa</h4><p>{{ props.appInfo?.version ?? '正在读取版本' }}<span v-if="props.appInfo"> · {{ props.appInfo.platform === 'darwin' ? 'macOS' : props.appInfo.platform === 'win32' ? 'Windows' : props.appInfo.platform }}</span></p></div><span v-if="props.appInfo" class="settings-subtle-badge">{{ settingsBuildMode === 'development' ? '开发版' : '正式版' }}</span></div>
            <details class="settings-inline-details"><summary>许可与组件</summary><p class="muted-copy">音频转换组件：FFmpeg 8.1.2，按 LGPL 2.1 或更高版本许可。随应用原生组件提供对应源码、许可证和构建选项（Contents/Resources/ffmpeg/darwin-arm64/legal）。转换构建通过校验不代表设备或听感认证。</p></details>
          </article>
        </div>

        <div v-else-if="activeCategory === 'library'" id="settings-pane-library" class="settings-pane" role="tabpanel" aria-labelledby="settings-tab-library">
          <fieldset v-if="servicesStarted" class="settings-service-controls" data-settings-service-controls :disabled="!servicesReady" :inert="!servicesReady" :aria-describedby="servicesReady ? undefined : 'settings-service-status'" aria-label="音乐库服务操作">
            <article class="settings-card settings-glass-panel settings-maintenance-card" aria-label="曲库治理与封面工作台">
              <div class="settings-row">
                <div class="settings-row-copy">
                  <h4>曲库治理中心 <span class="settings-subtle-badge">主力推荐</span></h4>
                  <p>整轨无损分轨（WAV 直切不转 FLAC）、乱码还原、艺人合并、多版本首选锁定、高置信批量补封面与同步歌词、双机 NAS 快照同步。</p>
                </div>
                <button type="button" class="primary-button" data-settings-action="open-governance" @click="emit('open-governance')">打开曲库治理中心</button>
              </div>
              <div class="settings-row settings-row-divider">
                <div class="settings-row-copy">
                  <h4>CoverDrop 工作台 <span class="settings-subtle-badge">旧版备用</span></h4>
                  <p>保留用于冷门绝版碟的内嵌网页搜图（豆瓣 / Bing / Google），以及手动修改磁盘源文件的底层整理操作。</p>
                </div>
                <button type="button" class="secondary-button" data-settings-action="open-coverdrop" :disabled="props.workbenchLibrary?.addingLibrary.value || props.workbenchLibrary?.pending.value" @click="emit('organize-library')">打开 CoverDrop 工作台</button>
              </div>
            </article>
            <LocalLibrarySettings :workspace="props.workbenchLibrary" :relocation-session="props.localRelocationSession" @updated="emit('updated')" @scan-observed="emit('scan-observed')" @organize="emit('organize-library')" />
            <AcousticEngineSettings
              v-if="props.backgroundEngines?.available.value"
              :snapshot="props.backgroundEngines.snapshot.value"
              :loading="props.backgroundEngines.loading.value"
              :busy="props.backgroundEngines.busy.value"
              :notice="props.backgroundEngines.notice.value"
              :error="props.backgroundEngines.error.value"
              @refresh="props.backgroundEngines.refresh()"
              @control-task="props.backgroundEngines.controlTask($event.taskId, $event.action)"
              @update-policy="props.backgroundEngines.updatePolicy($event)"
              @start-download="props.backgroundEngines.startModelDownload($event)"
              @pick-local-pack="props.backgroundEngines.pickAndImportModelPack()"
              @sync-lan-peer="props.backgroundEngines.syncFromLanPeer($event.peerBaseUrl, $event.includeAcousticIndex)"
              @remove-model="props.backgroundEngines.removeModelPack()"
              @trigger-incremental="props.backgroundEngines.triggerIncrementalIndex($event)"
              @pick-sacd-extract="props.backgroundEngines.pickSacdExtractBinary()"
            />
          </fieldset>
        </div>

        <div v-else-if="activeCategory === 'playback'" id="settings-pane-playback" class="settings-pane" role="tabpanel" aria-labelledby="settings-tab-playback">
          <article class="settings-card settings-glass-panel">
            <div class="settings-row"><div class="settings-row-copy"><label class="settings-row-title" for="quality-select">音质偏好</label><p>在下一次开始播放时应用</p></div><select id="quality-select" :value="props.selectedQuality" @change="emit('update:selectedQuality', ($event.target as HTMLSelectElement).value as PlaybackQualityPreference)"><option value="auto">自动 · 最高可用音质</option><option value="standard">标准</option><option value="exhigh">超高</option><option value="lossless">无损</option><option value="hires">Hi-Res</option></select></div>
            <p class="settings-footnote">当前歌曲不会重新开始，实际音质可在播放栏查看。</p>
          </article>
          <fieldset v-if="servicesStarted" class="settings-service-controls" data-settings-service-controls :disabled="!servicesReady" :inert="!servicesReady" :aria-describedby="servicesReady ? undefined : 'settings-service-status'" aria-label="音频引擎与歌词连接操作">
            <article v-if="audioEngineAvailable" class="settings-card settings-glass-panel">
              <div class="settings-row">
                <div class="settings-row-copy">
                  <h4>64-bit 原生音频引擎与调音台</h4>
                  <p>10 段参数均衡 (PEQ)、Fletcher-Munson 等响度、EBU R128 统一响度、REW 房间卷积、CoreAudio 独占直出与 UPnP 网播（Aurender N200）。</p>
                </div>
                <button type="button" class="primary-button" data-settings-action="open-audio-dsp" @click="emit('open-audio-dsp')">打开调音台</button>
              </div>
            </article>
            <RoonDisplaySettings />
          </fieldset>
        </div>

        <div v-else-if="activeCategory === 'roon'" id="settings-pane-roon" class="settings-pane" role="tabpanel" aria-labelledby="settings-tab-roon">
          <fieldset v-if="servicesStarted" class="settings-service-controls" data-settings-service-controls :disabled="!servicesReady" :inert="!servicesReady" :aria-describedby="servicesReady ? undefined : 'settings-service-status'" aria-label="设备与手机连接操作">
          <article class="settings-card settings-glass-panel">
            <div class="panel-heading"><div><h4>播放设备与输出路由</h4><p>选择本机 CoreAudio DAC、局域网 UPnP 网播或 Roon Zone</p></div><span class="settings-status-pill" :class="'is-' + props.roonStatus">{{ roonStatusLabel(props.roonStatus) }}</span></div>
            <div class="settings-row"><div class="settings-row-copy"><label class="settings-row-title" for="zone-select">当前设备</label><p>{{ props.selectedZone?.displayName ?? zoneLifecycleLabel(props.zoneStatus) }}</p></div><select id="zone-select" :value="props.selectedZone?.zoneId ?? ''" :disabled="(props.zoneStatus === 'core-disconnected' || props.zoneStatus === 'loading' || props.zoneStatus === 'empty') && props.zones.length === 0" @change="emit('select-zone', ($event.target as HTMLSelectElement).value)"><option value="" disabled>{{ zoneLifecycleLabel(props.zoneStatus) }}</option><option v-for="zone in props.zones" :key="zone.zoneId" :value="zone.zoneId">{{ zone.displayName }}</option></select></div>
            <div class="settings-card-footer"><span class="settings-footnote">本机 DAC 与 UPnP 设备无需 Roon Core 即可直出</span><button type="button" class="text-button" :disabled="props.zoneStatus === 'loading'" @click="emit('refresh-zones')">刷新设备</button></div>
          </article>
          <MobileConnectionSettings />
          </fieldset>
        </div>

        <div v-else-if="activeCategory === 'account'" id="settings-pane-account" class="settings-pane settings-pane-account" role="tabpanel" aria-labelledby="settings-tab-account">
          <fieldset v-if="servicesStarted" class="settings-service-controls" data-settings-service-controls :disabled="!servicesReady" :inert="!servicesReady" :aria-describedby="servicesReady ? undefined : 'settings-service-status'" aria-label="音乐账户操作">
          <article class="account-settings-hero settings-glass-panel">
            <div class="account-settings-avatar" :class="'is-' + props.accountState.status"><span>{{ props.accountState.profile?.displayName?.slice(0, 1) ?? '♪' }}</span><img v-if="props.accountState.profile?.avatarUrl" :src="props.accountState.profile.avatarUrl" alt="" @error="hideBrokenAvatar" /></div>
            <div class="account-settings-copy"><p class="section-kicker">网易云音乐</p><h3>{{ props.accountState.profile?.displayName ?? '连接你的音乐账户' }}</h3><p>{{ accountStatusLabel(props.accountState.status, props.authState.status) }}</p></div>
            <div class="account-settings-actions"><button type="button" class="secondary-button" :disabled="props.accountState.status === 'loading'" @click="emit('refresh-account')">刷新账户</button><button v-if="props.authState.status !== 'authorized' || props.accountState.status === 'missing'" type="button" class="primary-button" :disabled="props.authState.status === 'creating' || acceptsPolling(props.authState)" @click="emit('begin-login')">{{ props.authState.status === 'expired' ? '重新扫码' : props.authState.status === 'creating' ? '生成中…' : '扫码登录' }}</button><button v-if="props.authState.status === 'authorized'" type="button" class="destructive-button" @click="emit('logout')">退出登录</button></div>
            <div v-if="props.authState.qrImage" class="account-qr-frame"><img :src="props.authState.qrImage" alt="网易云登录二维码" /></div>
            <div v-if="acceptsPolling(props.authState)" class="account-login-actions"><span>请使用网易云音乐扫码确认</span><button type="button" class="secondary-button" @click="emit('cancel-login')">取消</button></div>
            <p v-if="props.accountError" class="persistent-error" role="alert">{{ props.accountError }}</p><p v-if="props.authError" class="persistent-error" role="alert">登录暂时不可用，请稍后重试。</p>
          </article>
          </fieldset>
        </div>

        <div v-else-if="activeCategory === 'advanced'" id="settings-pane-advanced" class="settings-pane" role="tabpanel" aria-labelledby="settings-tab-advanced">
          <fieldset v-if="servicesStarted" class="settings-service-controls" data-settings-service-controls :disabled="!servicesReady" :inert="!servicesReady" :aria-describedby="servicesReady ? undefined : 'settings-service-status'" aria-label="资料整理与服务操作">
          <p v-if="props.workbenchLibrary?.error?.value" class="persistent-error" role="alert">{{ props.workbenchLibrary.error.value }}</p>
          <section class="settings-group" aria-label="资料整理"><h4 class="settings-group-title">资料整理</h4><div class="settings-disclosure-list settings-glass-panel">
            <details :open="advancedPanels.ai" @toggle="toggleAdvanced('ai', $event)"><summary><span><strong>智能整理服务</strong><small>名称识别使用的模型与服务</small></span><span v-if="aiSettingsState || !props.workbenchLibrary" class="settings-summary-status" role="status">{{ aiSettingsState || '未就绪' }}</span><SidebarIcon name="chevron-right" :size="15" /></summary><div class="settings-disclosure-content"><LocalAiSettings v-if="props.workbenchLibrary && advancedPanels.ai" :model="props.workbenchLibrary" /><p v-else-if="!props.workbenchLibrary" class="settings-note">音乐库服务尚未就绪，请稍后重新进入设置。</p></div></details>
            <details :open="advancedPanels.source" @toggle="toggleAdvanced('source', $event)"><summary><span><strong>音乐文件写入</strong><small>管理标签与封面的写入权限</small></span><span v-if="!SourceWritesSettings" class="settings-summary-status" role="status">未就绪</span><SidebarIcon name="chevron-right" :size="15" /></summary><div class="settings-disclosure-content"><SourceWritesSettings v-if="SourceWritesSettings && advancedPanels.source" /><p v-else-if="!SourceWritesSettings" class="settings-note">文件写入暂不可用，音乐库内的资料整理仍可使用。</p></div></details>
            <details :open="advancedPanels.inventory" @toggle="toggleAdvanced('inventory', $event)"><summary><span><strong>实物收藏查询</strong><small>可选的库存查询加速</small></span><SidebarIcon name="chevron-right" :size="15" /></summary><div class="settings-disclosure-content"><CollectionReadonlySettings v-if="advancedPanels.inventory" /></div></details>
          </div></section>
          <section class="settings-group" aria-label="连接与诊断"><h4 class="settings-group-title">连接与诊断</h4><div class="settings-disclosure-list settings-glass-panel"><details :open="advancedPanels.remote" @toggle="toggleAdvanced('remote', $event)"><summary><span><strong>SSH 回退</strong><small>{{ props.remoteSshTarget || '连接另一台电脑上的 Core' }} · {{ remoteStatusLabel(props.remoteCoreState.status) }}</small></span><SidebarIcon name="chevron-right" :size="15" /></summary><div v-if="advancedPanels.remote" class="settings-disclosure-content">
      <article class="settings-card settings-glass-panel remote-core-settings" data-remote-core-settings>
        <div class="panel-heading"><div><p class="section-kicker">高级</p><h3>SSH 回退连接</h3></div><span class="settings-status-pill" :class="'is-' + props.remoteCoreState.status">{{ remoteStatusLabel(props.remoteCoreState.status) }}</span></div>
        <p class="muted-copy">同一局域网默认通过 Roon 自动连接并传送音频。以下 SSH 通道仅供手动回退。</p>
        <label class="field-label" for="remote-ssh-target">SSH 目标</label>
        <input id="remote-ssh-target" :value="props.remoteSshTarget" type="text" maxlength="255" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="macmini 或 user@host" :disabled="props.remoteCoreState.status === 'checking' || props.remoteCoreState.status === 'starting' || props.remoteCoreState.status === 'ready' || props.remoteCoreState.status === 'reconnecting' || props.remoteCoreState.status === 'stopping'" @input="emit('update:remote-ssh-target', ($event.target as HTMLInputElement).value)" />
        <p class="muted-copy">仅允许已配置的SSH别名或user@host；密码不会在应用中读取、保存或传递，SSH 必须使用已有 key 与 known_hosts。</p>
        <dl class="detail-list remote-core-details"><div><dt>当前目标</dt><dd>{{ props.remoteCoreState.sshTarget || '尚未连接' }}</dd></div><div><dt>远程端口</dt><dd>{{ props.remoteCoreState.remoteStreamPort ?? '—' }}</dd></div><div><dt>本地 Gateway</dt><dd>127.0.0.1:{{ props.remoteCoreState.localStreamPort }}</dd></div><div><dt>健康检查</dt><dd>{{ props.remoteCoreState.remoteHealth === 'available' ? '可用' : '未确认' }}</dd></div></dl>
        <p class="muted-copy">SSH 不会在启动时自动启用；需要时点击连接。</p>
        <p v-if="props.remoteCoreState.failure" class="persistent-error remote-core-failure"><span>{{ props.remoteCoreState.failure.message }}</span><span>错误码：{{ props.remoteCoreState.failure.code }}</span></p>
        <div class="button-row remote-core-actions"><button v-if="props.remoteCoreState.status === 'idle' || props.remoteCoreState.status === 'failed' || props.remoteCoreState.status === 'disconnected'" type="button" class="primary-button" :disabled="!props.remoteSshTarget" @click="emit('start-remote-core')">启用 SSH 回退</button><button v-else type="button" class="secondary-button" :disabled="props.remoteCoreState.status === 'stopping'" @click="emit('stop-remote-core')">停止 SSH 回退</button><button type="button" class="secondary-button" :disabled="!props.remoteSshTarget.trim() || props.remoteCoreState.status === 'checking' || props.remoteCoreState.status === 'starting' || props.remoteCoreState.status === 'reconnecting' || props.remoteCoreState.status === 'stopping'" @click="emit('reconnect-remote-core')">重连</button></div>
      </article>
          </div></details></div><p v-if="props.remoteCoreState.failure && !advancedPanels.remote" class="persistent-error" role="alert">{{ props.remoteCoreState.failure.message }}</p></section>
          </fieldset>
          <article class="settings-card settings-glass-panel settings-support"><div class="settings-row"><div class="settings-row-copy"><h4>操作记录与诊断</h4><p>核对未确认的操作，或排查使用中遇到的问题</p></div><button type="button" class="secondary-button settings-diagnostics-link" @click="emit('diagnostics')">打开诊断</button></div><div class="settings-support-actions"><slot v-if="servicesReady" name="application-tools" /></div></article>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.settings-redesign.settings-with-studio { display: flex; flex: 1; flex-direction: column; min-width: 0; min-height: 0; width: 100%; max-width: none; margin: 0; padding: 8px clamp(10px, 2vw, 24px) 0; box-sizing: border-box; overflow: hidden; }
.settings-redesign.settings-with-governance { width: 100%; max-width: none; margin: 0; padding: 0; }
.settings-governance-host { width: 100%; min-width: 0; }
.settings-maintenance-card { display: grid; gap: 16px; }
.settings-maintenance-card h4 { display: inline-flex; align-items: center; gap: 8px; margin: 0 0 4px; font-size: 15px; }
.settings-maintenance-card .settings-row-divider { padding-top: 16px; border-top: 1px solid var(--mb-divider); }
.settings-with-studio .settings-page-heading { flex: 0 0 auto; margin-bottom: 4px; }
.settings-studio { flex: 1; display: grid; grid-template-rows: auto minmax(0, 1fr); min-width: 0; min-height: 0; gap: 8px; }
.settings-studio-content { display: flex; min-width: 0; min-height: 0; }
@media (max-height: 740px) {
  .settings-with-studio .settings-page-heading { position: absolute; width: 1px; height: 1px; padding: 0; margin: 0; overflow: hidden; clip-path: inset(50%); }
}
.settings-studio > .back-link { justify-self: start; }
.settings-service-controls { display: grid; gap: inherit; min-width: 0; margin: 0; padding: 0; border: 0; }
</style>
