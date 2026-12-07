<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{
  currentStep: number
  dirty: boolean
  splitDirty: boolean
  disabled?: boolean
  hasTracks: boolean
}>()

const emit = defineEmits<{
  jump: [target: 'media' | 'versions' | 'execution' | 'plan' | 'direct-deck' | 'calibration']
}>()

const steps = computed(() => [
  { id: 1, title: '选曲与分面', subtitle: props.dirty ? '有未保存改动' : '编排 A/B 曲序', target: null as null | 'media' | 'versions' | 'execution' | 'plan' },
  { id: 2, title: '选带与核源', subtitle: props.splitDirty ? '分面待复算' : '核算时长并预留磁带', target: 'media' as const },
  { id: 3, title: '冻结与备轨', subtitle: '锁定版次或导入 Logic', target: 'versions' as const },
  { id: 4, title: '预检与开录', subtitle: '声卡核验 / 正式录制', target: 'plan' as const },
])

function stepState(stepId: number): 'done' | 'active' | 'upcoming' {
  if (stepId < props.currentStep) return 'done'
  if (stepId === props.currentStep) return 'active'
  return 'upcoming'
}
</script>

<template>
  <div class="studio-stepper-bar" aria-label="录音制作进度">
    <ol class="stepper-track">
      <li v-for="step in steps" :key="step.id" :class="`is-${stepState(step.id)}`">
        <button
          v-if="step.target"
          type="button"
          class="step-node"
          :disabled="disabled || dirty || (step.target !== 'media' && splitDirty)"
          @click="emit('jump', step.target)"
        >
          <span class="step-dot">{{ stepState(step.id) === 'done' ? '✓' : step.id }}</span>
          <span class="step-text">
            <strong>{{ step.title }}</strong>
            <small>{{ step.subtitle }}</small>
          </span>
        </button>
        <div v-else class="step-node is-static">
          <span class="step-dot">{{ stepState(step.id) === 'done' ? '✓' : step.id }}</span>
          <span class="step-text">
            <strong>{{ step.title }}</strong>
            <small>{{ step.subtitle }}</small>
          </span>
        </div>
      </li>
    </ol>

    <div class="stepper-shortcuts">
      <button
        type="button"
        class="shortcut-pill is-deck"
        :disabled="disabled || dirty || splitDirty || !hasTracks"
        title="直接将当前 A/B 面通过 Roon 连播输出到你的卡座，跳过母带冻结"
        @click="emit('jump', 'direct-deck')"
      >⚡ Roon 直出速录此盘</button>
      <button
        type="button"
        class="shortcut-pill"
        :disabled="disabled || dirty || splitDirty"
        @click="emit('jump', 'calibration')"
      >校准声卡电平</button>
    </div>
  </div>
</template>

<style scoped>
.studio-stepper-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px 16px;
  margin-bottom: 18px;
  padding: 12px 16px;
  border: 1px solid var(--mb-glass-border);
  border-radius: 14px;
  background: var(--recording-card-bg, var(--mb-bg-base));
}
.stepper-track {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 18px;
  flex: 1 1 460px;
}
.step-node {
  display: inline-flex;
  align-items: center;
  gap: 9px;
  padding: 5px 8px;
  border: 1px solid transparent;
  border-radius: 10px;
  background: transparent;
  color: var(--mb-text-primary);
  text-align: left;
  font: inherit;
  cursor: pointer;
  transition: background-color 150ms ease, border-color 150ms ease;
}
.step-node.is-static {
  cursor: default;
}
.step-node:not(.is-static):hover:not(:disabled) {
  background: var(--mb-glass-clear);
  border-color: var(--mb-glass-border);
}
.step-node:disabled {
  opacity: 0.52;
  cursor: not-allowed;
}
.step-dot {
  flex: 0 0 24px;
  height: 24px;
  display: inline-grid;
  place-items: center;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  background: var(--mb-glass-clear);
  color: var(--mb-text-secondary);
  border: 1px solid var(--mb-glass-border);
}
li.is-done .step-dot {
  background: color-mix(in srgb, #22c55e 18%, transparent);
  color: #4ade80;
  border-color: color-mix(in srgb, #22c55e 45%, transparent);
}
li.is-active .step-dot {
  background: var(--mb-accent);
  color: var(--mb-on-accent, #ffffff);
  border-color: var(--mb-accent);
}
.step-text strong {
  display: block;
  font-size: 12.5px;
  font-weight: 660;
  line-height: 1.25;
}
li.is-upcoming .step-text strong {
  color: var(--mb-text-secondary);
}
.step-text small {
  display: block;
  font-size: 11px;
  color: var(--mb-text-secondary);
}
.stepper-shortcuts {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
.shortcut-pill {
  min-height: 34px;
  padding: 5px 12px;
  border-radius: 999px;
  border: 1px solid var(--mb-glass-border);
  background: var(--mb-glass-clear);
  color: var(--mb-text-primary);
  font: inherit;
  font-size: 12px;
  font-weight: 620;
  cursor: pointer;
  transition: border-color 150ms ease, transform 120ms ease;
}
.shortcut-pill:active:not(:disabled) { transform: scale(0.985); }
.shortcut-pill.is-deck {
  border-color: color-mix(in srgb, var(--mb-accent) 45%, var(--mb-glass-border));
  background: var(--mb-accent-soft);
  color: var(--mb-accent);
}
.shortcut-pill:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
</style>
