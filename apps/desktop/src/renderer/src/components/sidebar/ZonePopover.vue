<script setup lang="ts">
import { computed } from 'vue'
import type { PublicRoonZone } from '@music-bridge/contracts'
import SidebarIcon from './SidebarIcon.vue'
import { zoneLifecycleLabel, type ZoneLifecycleStatus } from '../../zone-lifecycle.js'

const props = defineProps<{
  zones: readonly PublicRoonZone[]
  selectedZone?: PublicRoonZone
  roonStatus: string
  zoneStatus: ZoneLifecycleStatus
}>()

const emit = defineEmits<{
  select: [zoneId: string]
  'open-audio-dsp': []
  close: []
}>()

const hasAudioEngine = computed(() => typeof window !== 'undefined' && Boolean(window.musicBridgeAudio))

const dacZones = computed(() => props.zones.filter(z => z.zoneId.startsWith('mousa-dac:')))
const upnpZones = computed(() => props.zones.filter(z => z.zoneId.startsWith('mousa-upnp:')))
const roonZones = computed(() =>
  props.zones.filter(z => !z.zoneId.startsWith('mousa-dac:') && !z.zoneId.startsWith('mousa-upnp:')),
)

function cleanZoneName(displayName: string): string {
  return displayName.replace(/^\[(?:本机直出|UPnP 网播)\]\s*/u, '')
}

function roonLabel(status: string): string {
  if (status === 'disconnected') return 'Roon 未连接'
  if (status === 'ready' || status === 'paired') return 'Roon 已连接'
  return 'Roon 连接中'
}

function openDsp(): void {
  emit('close')
  emit('open-audio-dsp')
}
</script>

<template>
  <div class="sidebar-popover zone-popover" role="dialog" aria-label="播放设备" @keydown.esc="emit('close')">
    <div class="popover-heading">
      <strong>播放设备</strong>
      <button type="button" class="popover-close" aria-label="关闭播放设备" @click="emit('close')">×</button>
    </div>

    <p v-if="zoneStatus === 'loading' && !zones.length" class="popover-empty">{{ zoneLifecycleLabel(zoneStatus) }}</p>
    <div v-else-if="zones.length" class="zone-list zone-list-scroll">
      <template v-if="dacZones.length">
        <p class="zone-group-label">本机直出 DAC (CoreAudio)</p>
        <button
          v-for="zone in dacZones"
          :key="zone.zoneId"
          type="button"
          class="zone-option"
          :class="{ selected: zone.selected || zone.zoneId === selectedZone?.zoneId }"
          @click="emit('select', zone.zoneId)"
        >
          <span class="zone-option-label">
            <SidebarIcon name="speaker" :size="15" />
            <span class="zone-option-name">{{ cleanZoneName(zone.displayName) }}</span>
            <em class="zone-kind-tag is-dac">DAC</em>
          </span>
          <span v-if="zone.selected || zone.zoneId === selectedZone?.zoneId" class="zone-check" aria-label="当前播放设备">✓</span>
        </button>
      </template>

      <template v-if="upnpZones.length">
        <p class="zone-group-label">局域网 UPnP / DLNA 网播</p>
        <button
          v-for="zone in upnpZones"
          :key="zone.zoneId"
          type="button"
          class="zone-option"
          :class="{ selected: zone.selected || zone.zoneId === selectedZone?.zoneId }"
          @click="emit('select', zone.zoneId)"
        >
          <span class="zone-option-label">
            <SidebarIcon name="speaker" :size="15" />
            <span class="zone-option-name">{{ cleanZoneName(zone.displayName) }}</span>
            <em class="zone-kind-tag is-upnp">UPnP</em>
          </span>
          <span v-if="zone.selected || zone.zoneId === selectedZone?.zoneId" class="zone-check" aria-label="当前播放设备">✓</span>
        </button>
      </template>

      <template v-if="roonZones.length">
        <p v-if="dacZones.length || upnpZones.length" class="zone-group-label">Roon 播放设备</p>
        <button
          v-for="zone in roonZones"
          :key="zone.zoneId"
          type="button"
          class="zone-option"
          :class="{ selected: zone.selected || zone.zoneId === selectedZone?.zoneId }"
          @click="emit('select', zone.zoneId)"
        >
          <span class="zone-option-label">
            <SidebarIcon name="speaker" :size="15" />
            <span class="zone-option-name">{{ zone.displayName }}</span>
          </span>
          <span v-if="zone.selected || zone.zoneId === selectedZone?.zoneId" class="zone-check" aria-label="当前播放设备">✓</span>
        </button>
      </template>
    </div>
    <p v-else class="popover-empty">{{ zoneLifecycleLabel(zoneStatus) }}</p>

    <div class="popover-divider"></div>
    <div class="zone-popover-footer">
      <p class="popover-status"><i class="status-led" :class="roonStatus"></i>{{ roonLabel(roonStatus) }}</p>
      <button v-if="hasAudioEngine" type="button" class="zone-dsp-entry" @click="openDsp">
        64-bit 调音台
      </button>
    </div>
  </div>
</template>

<style scoped>
.zone-list-scroll {
  max-height: 360px;
  overflow-y: auto;
}

.zone-group-label {
  margin: 8px 6px 4px;
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: var(--mb-text-tertiary);
}

.zone-group-label:first-child {
  margin-top: 2px;
}

.zone-option-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1 1 auto;
}

.zone-option-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.zone-kind-tag {
  flex: 0 0 auto;
  font-style: normal;
  font-size: 9.5px;
  font-weight: 650;
  padding: 1px 6px;
  border-radius: 999px;
  border: 1px solid var(--mb-glass-border);
  background: var(--mb-glass-clear);
  color: var(--mb-text-secondary);
}

.zone-kind-tag.is-dac {
  border-color: rgba(42, 182, 115, 0.45);
  color: var(--mb-success, #2ab673);
}

.zone-kind-tag.is-upnp {
  border-color: rgba(59, 130, 246, 0.45);
  color: #3b82f6;
}

.zone-popover-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.zone-dsp-entry {
  flex: 0 0 auto;
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid var(--mb-glass-border);
  background: var(--mb-glass-clear);
  color: var(--mb-accent);
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
}
</style>
