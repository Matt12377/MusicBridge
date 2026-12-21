<script setup lang="ts">
import { computed, onMounted, onUnmounted } from 'vue'
import { useMousaOne } from '../../composables/useMousaOne.js'
import type { MousaOneDesktopDevice } from '../../../../shared/mousa-one-desktop.js'

const one = useMousaOne()
let pollTimer: ReturnType<typeof setInterval> | undefined

const badgeText = computed(() => {
  if (!one.available.value) return '未就绪'
  if (one.summary.value && !one.summary.value.enabled) return '已关闭'
  if (one.devices.value.length > 0) return `已绑定 ${one.devices.value.length} 台`
  return '等待配对'
})

const conflictKindLabel: Record<string, string> = {
  heart_revision_conflict: '红心旧写冲突',
  edition_selection_required: '待选发行版本',
  specified_version_unavailable: '指定版本不可同步',
  queue_revision_conflict: '共享队列并发冲突',
}

function progressPercent(dev: MousaOneDesktopDevice): number {
  if (dev.summary.total <= 0) return 100
  return Math.round((dev.summary.verifiedPlayable / dev.summary.total) * 100)
}

function deviceNameById(deviceId: string): string {
  return one.devices.value.find(d => d.deviceId === deviceId)?.deviceName ?? deviceId.slice(-6)
}

const queueModeLabel = computed(() => {
  const st = one.queueStatus.value
  if (!st) return '未读取'
  if (st.attached && st.mode === 'active') return '续播中'
  if (st.mode === 'exhausted') return '已播尽（保留队列）'
  return st.totalEntries > 0 ? '待续播（未接管）' : '空队列'
})

function bindCandidate(targetId: string): void {
  const candidate = one.relayBinding.value?.candidates.find(c => c.targetId === targetId)
  if (!candidate) return
  void one.setRelayOutputBinding({
    targetId: candidate.targetId,
    zoneId: candidate.zoneId,
    udn: candidate.udn,
    displayName: candidate.friendlyName || candidate.modelName || candidate.targetId,
  })
}

onMounted(() => {
  if (!one.available.value) return
  void one.refresh()
  pollTimer = setInterval(() => {
    if (!one.busy.value) void one.refresh()
  }, 8000)
})

onUnmounted(() => {
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = undefined
  }
})
</script>

<template>
  <article class="settings-card settings-glass-panel mousa-one-card" data-mousa-one-devices aria-labelledby="mousa-one-heading">
    <header class="one-head">
      <div>
        <h3 id="mousa-one-heading">Mousa One 随身播放器（NW-ZX706）</h3>
        <p class="one-subtitle">管理当前成员绑定的离线无损随身机，查看原件同步进度、跟进歌单与跨端冲突。</p>
      </div>
      <div class="one-head-actions">
        <span class="one-badge" :class="{ 'is-ready': one.devices.value.length > 0 }" role="status">{{ badgeText }}</span>
        <button type="button" class="text-button" :disabled="one.loading.value || one.busy.value" @click="one.refresh()">刷新</button>
      </div>
    </header>

    <p v-if="!one.available.value" class="one-note" role="status">Mousa One 同步服务尚未就绪。</p>
    <template v-else>
      <section v-if="one.devices.value.length === 0" class="one-empty">
        <p>当前成员尚未绑定 Mousa One（Sony NW-ZX706）。</p>
        <p class="one-hint">开启上方的「手机连接」，在 706 上的 Mousa One 选择这台 Mac 并完成六位验证码配对后，此处会自动显示设备，并在专辑与曲目菜单开放「发送到 Mousa One」入口。</p>
      </section>

      <ul v-else class="one-device-list">
        <li v-for="dev in one.devices.value" :key="dev.deviceId" class="one-device-item">
          <div class="one-device-top">
            <div class="one-device-meta">
              <strong>{{ dev.deviceName }}</strong>
              <small>{{ dev.model || 'Mousa One' }} · 绑定代次 #{{ dev.boundEpoch }} · {{ dev.deviceId.slice(-6) }}</small>
            </div>
            <span class="one-progress-ratio">
              {{ dev.summary.verifiedPlayable }} / {{ dev.summary.total }} 首已验证可播
            </span>
          </div>
          <div class="one-progress-track" role="progressbar" :aria-valuenow="progressPercent(dev)" aria-valuemin="0" aria-valuemax="100">
            <div class="one-progress-fill" :style="{ width: `${progressPercent(dev)}%` }" />
          </div>
          <div class="one-stat-pills">
            <span class="one-pill is-ok">可播 {{ dev.summary.verifiedPlayable }}</span>
            <span v-if="dev.summary.inProgress > 0" class="one-pill is-active">待同步 / 传输中 {{ dev.summary.inProgress }}</span>
            <span v-if="dev.summary.transferredUnverified > 0" class="one-pill">待验 {{ dev.summary.transferredUnverified }}</span>
            <span v-if="dev.summary.needEditionChoice > 0" class="one-pill is-warn">待选版 {{ dev.summary.needEditionChoice }}</span>
            <span v-if="dev.summary.failed > 0" class="one-pill is-danger">失败 {{ dev.summary.failed }}</span>
          </div>
        </li>
      </ul>

      <section v-if="one.queueStatus.value" class="one-subsection" data-mousa-one-queue aria-labelledby="mousa-one-queue-heading">
        <div class="one-subhead">
          <h4 id="mousa-one-queue-heading">共享长队列续播（{{ queueModeLabel }}）</h4>
          <span class="one-pill" :class="{ 'is-active': one.queueStatus.value.attached }">
            {{ one.queueStatus.value.totalEntries }} 首{{ one.queueStatus.value.shuffleMode === 'round' ? ' · 固定随机轮次' : '' }}
          </span>
        </div>
        <p class="one-hint">
          仅在您主动点击「续播共享队列」或从 706 显式投送时接管家用输出，重连绝不抢播，且严禁调节家用功放音量。
        </p>
        <div class="one-action-row">
          <button
            type="button"
            class="secondary-button"
            data-mousa-one-queue-resume
            :disabled="one.busy.value || one.queueStatus.value.totalEntries === 0"
            @click="one.resumeSharedQueue(one.queueStatus.value.entriesRevision ? { expectedEntriesRevision: one.queueStatus.value.entriesRevision } : undefined)"
          >
            {{ one.queueStatus.value.attached ? '重新定位续播' : '续播共享队列' }}
          </button>
          <button
            type="button"
            class="text-button"
            data-mousa-one-queue-prev
            :disabled="one.busy.value || !one.queueStatus.value.attached"
            @click="one.advanceSharedQueue('previous')"
          >
            上一首
          </button>
          <button
            type="button"
            class="text-button"
            data-mousa-one-queue-next
            :disabled="one.busy.value || !one.queueStatus.value.attached"
            @click="one.advanceSharedQueue('next')"
          >
            下一首
          </button>
          <button
            type="button"
            class="text-button"
            data-mousa-one-queue-detach
            :disabled="one.busy.value || !one.queueStatus.value.attached"
            @click="one.detachSharedQueue()"
          >
            脱钩（保留队列）
          </button>
        </div>
      </section>

      <section v-if="one.relayBinding.value" class="one-subsection" data-mousa-one-relay-binding aria-labelledby="mousa-one-relay-heading">
        <div class="one-subhead">
          <h4 id="mousa-one-relay-heading">家用 N200 显式输出绑定</h4>
          <span class="one-pill" :class="{ 'is-ok': Boolean(one.relayBinding.value.bound) }">
            {{ one.relayBinding.value.bound ? `已绑定：${one.relayBinding.value.bound.displayName || one.relayBinding.value.bound.targetId}` : '未绑定（其他 UPnP 均标记为未核验）' }}
          </span>
        </div>
        <p class="one-hint">
          仅按稳定 UDN/目标标识人工确认 N200，绝不凭设备名称猜测；未绑定时任意 UPnP 接收器都会诚实报告为普通 UPnP。
        </p>
        <div v-if="one.relayBinding.value.candidates.length > 0" class="one-sublist-wrap">
          <ul class="one-sublist">
            <li v-for="cand in one.relayBinding.value.candidates" :key="cand.targetId">
              <div class="one-subcopy">
                <span>{{ cand.friendlyName || cand.modelName || cand.zoneId }}</span>
                <small>{{ cand.targetId }} · {{ cand.online ? '在线' : '离线' }}</small>
              </div>
              <button
                v-if="one.relayBinding.value.bound?.targetId === cand.targetId"
                type="button"
                class="text-button"
                :disabled="one.busy.value"
                @click="one.setRelayOutputBinding({ clear: true })"
              >
                解除绑定
              </button>
              <button
                v-else
                type="button"
                class="secondary-button"
                :disabled="one.busy.value"
                @click="bindCandidate(cand.targetId)"
              >
                绑定为 N200
              </button>
            </li>
          </ul>
        </div>
        <div v-else-if="one.relayBinding.value.bound" class="one-action-row">
          <button
            type="button"
            class="text-button"
            :disabled="one.busy.value"
            @click="one.setRelayOutputBinding({ clear: true })"
          >
            解除当前绑定
          </button>
        </div>
      </section>

      <section v-if="one.follows.value.length > 0" class="one-subsection" aria-labelledby="mousa-one-follows-heading">
        <h4 id="mousa-one-follows-heading">正在跟进的离线歌单（{{ one.follows.value.length }}）</h4>
        <ul class="one-sublist">
          <li v-for="follow in one.follows.value" :key="`${follow.deviceId}:${follow.playlistId}`">
            <div class="one-subcopy">
              <span>{{ follow.title }}</span>
              <small>目标设备：{{ deviceNameById(follow.deviceId) }}</small>
            </div>
            <button type="button" class="text-button" :disabled="one.busy.value" @click="one.unfollowPlaylist(follow.playlistId, follow.deviceId)">取消跟进</button>
          </li>
        </ul>
      </section>

      <section v-if="one.conflicts.value.length > 0" class="one-subsection" aria-labelledby="mousa-one-conflicts-heading">
        <h4 id="mousa-one-conflicts-heading">待处理的跨端冲突（{{ one.conflicts.value.length }}）</h4>
        <ul class="one-sublist">
          <li v-for="item in one.conflicts.value" :key="item.conflictId">
            <div class="one-subcopy">
              <span>{{ conflictKindLabel[item.kind] ?? item.kind }} · {{ item.entityId }}</span>
              <small>{{ item.summary }}</small>
            </div>
            <div class="one-conflict-actions">
              <button type="button" class="secondary-button" :disabled="one.busy.value" @click="one.resolveConflict(item.conflictId, 'keep_server')">保留本机</button>
              <button type="button" class="text-button" :disabled="one.busy.value" @click="one.resolveConflict(item.conflictId, 'dismiss')">忽略</button>
            </div>
          </li>
        </ul>
      </section>

      <p v-if="one.notice.value" class="one-note is-ok" role="status">{{ one.notice.value }}</p>
      <p v-if="one.error.value" class="one-note is-warn" role="alert">{{ one.error.value }}</p>
    </template>
  </article>
</template>

<style scoped>
.mousa-one-card.settings-card.settings-glass-panel { min-height: 0; color: var(--mb-text-primary); background: var(--mb-glass-clear); box-shadow: none; }
.one-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; margin-bottom: 12px; }
h3, h4, p { margin: 0; }
h3 { font-size: 16px; line-height: 1.4; font-weight: 650; }
h4 { font-size: 13px; line-height: 1.5; font-weight: 600; margin-bottom: 8px; }
.one-subtitle, .one-hint, .one-device-meta small, .one-subcopy small { margin-top: 4px; color: var(--mb-text-secondary); font-size: 12px; line-height: 1.6; }
.one-head-actions { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
.one-badge { padding: 4px 9px; border: 1px solid var(--mb-glass-border); border-radius: 999px; color: var(--mb-text-secondary); font-size: 11px; }
.one-badge.is-ready { color: var(--mb-success); border-color: color-mix(in srgb, var(--mb-success) 35%, transparent); }
.one-empty { padding: 12px 0 4px; font-size: 13px; }
.one-device-list, .one-sublist { margin: 0; padding: 0; list-style: none; display: grid; gap: 12px; }
.one-device-item { padding: 12px 14px; border: 1px solid var(--mb-glass-border); border-radius: 10px; background: var(--mb-glass-clear); display: grid; gap: 8px; }
.one-device-top { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.one-device-meta { display: grid; gap: 2px; min-width: 0; }
.one-progress-ratio { font-size: 12px; color: var(--mb-text-secondary); font-variant-numeric: tabular-nums; }
.one-progress-track { height: 6px; border-radius: 999px; background: color-mix(in srgb, var(--mb-text-secondary) 18%, transparent); overflow: hidden; }
.one-progress-fill { height: 100%; border-radius: 999px; background: var(--mb-accent); transition: width 0.25s ease; }
.one-stat-pills { display: flex; flex-wrap: wrap; gap: 6px; }
.one-pill { padding: 2px 8px; border-radius: 999px; font-size: 11px; border: 1px solid var(--mb-glass-border); color: var(--mb-text-secondary); }
.one-pill.is-ok { color: var(--mb-success); border-color: color-mix(in srgb, var(--mb-success) 30%, transparent); }
.one-pill.is-active { color: var(--mb-accent); border-color: color-mix(in srgb, var(--mb-accent) 35%, transparent); }
.one-pill.is-warn { color: var(--mb-warning); border-color: color-mix(in srgb, var(--mb-warning) 35%, transparent); }
.one-pill.is-danger { color: var(--mb-danger); border-color: color-mix(in srgb, var(--mb-danger) 35%, transparent); }
.one-subsection { margin-top: 16px; padding-top: 14px; border-top: 1px solid var(--mb-glass-border); }
.one-subhead { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; margin-bottom: 6px; }
.one-subhead h4 { margin-bottom: 0; }
.one-action-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 10px; }
.one-sublist-wrap { margin-top: 8px; }
.one-sublist li { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 6px 0; border-bottom: 1px solid var(--mb-glass-border); font-size: 13px; }
.one-subcopy { display: grid; gap: 2px; min-width: 0; }
.one-conflict-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
.one-note { margin-top: 10px; font-size: 12px; line-height: 1.6; color: var(--mb-text-secondary); }
.one-note.is-ok { color: var(--mb-success); }
.one-note.is-warn { color: var(--mb-warning); }
</style>
