<script setup lang="ts">
import { computed, inject } from 'vue'
import { appearanceKey, type UiStyle } from '../../appearance.js'

const props = defineProps<{
  expanded: boolean
}>()

const appearance = inject(appearanceKey, undefined)

const options: readonly { value: UiStyle; short: string; label: string; dot: string }[] = [
  { value: 'coda', short: 'Coda', label: 'Coda 清爽留白风格', dot: '#18181b' },
  { value: 'classic', short: '原版', label: '原版 Mousa 风格', dot: '#a8577b' },
  { value: 'apple', short: 'Apple', label: 'Apple Music 风格', dot: '#fa233b' },
  { value: 'suno', short: 'Suno', label: 'Suno Studio 风格', dot: '#ff6b2b' },
]

const currentStyle = computed<UiStyle>(() => appearance?.style.value ?? 'classic')
const activeIndex = computed(() => Math.max(0, options.findIndex(item => item.value === currentStyle.value)))
const currentOption = computed(() => options[activeIndex.value] ?? options[0])

function selectStyle(value: UiStyle): void {
  appearance?.selectStyle(value)
}

function cycleStyle(): void {
  const next = options[(activeIndex.value + 1) % options.length]
  if (next) appearance?.selectStyle(next.value)
}
</script>

<template>
  <div v-if="appearance" class="ui-style-switcher" :class="{ 'is-collapsed': !props.expanded }" data-component="UiStyleSwitcher">
    <div v-if="props.expanded" class="ui-style-segmented" role="radiogroup" aria-label="界面风格切换">
      <span
        class="ui-style-thumb"
        :data-style="currentStyle"
        :style="{ transform: `translateX(${activeIndex * 100}%)` }"
        aria-hidden="true"
      ></span>
      <button
        v-for="option in options"
        :key="option.value"
        type="button"
        role="radio"
        class="ui-style-segment"
        :class="{ 'is-active': currentStyle === option.value }"
        :aria-checked="currentStyle === option.value"
        :title="option.label"
        :data-ui-style-option="option.value"
        @click="selectStyle(option.value)"
      >
        <span class="ui-style-dot" :style="{ '--dot-color': option.dot }" aria-hidden="true"></span>
        <span>{{ option.short }}</span>
      </button>
    </div>
    <button
      v-else
      type="button"
      class="ui-style-cycle-button"
      :title="`切换界面风格（当前：${currentOption.label}）`"
      :aria-label="`切换界面风格，当前为${currentOption.label}`"
      @click="cycleStyle"
    >
      <span class="ui-style-dot is-large" :style="{ '--dot-color': currentOption.dot }" aria-hidden="true"></span>
    </button>
  </div>
</template>

<style scoped>
.ui-style-switcher {
  width: 100%;
  margin-bottom: 6px;
}
.ui-style-switcher.is-collapsed {
  display: flex;
  justify-content: center;
}
.ui-style-segmented {
  position: relative;
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  padding: 3px;
  border-radius: 12px;
  border: 1px solid var(--mb-glass-border, rgba(255, 255, 255, 0.24));
  background: var(--mb-frosted-control, rgba(255, 255, 255, 0.28));
  overflow: hidden;
}
.ui-style-thumb {
  position: absolute;
  top: 3px;
  bottom: 3px;
  left: 3px;
  width: calc((100% - 6px) / 4);
  border-radius: 9px;
  background: var(--mb-glass-strong, rgba(255, 255, 255, 0.82));
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.14);
  transition: transform 240ms cubic-bezier(0.23, 1, 0.32, 1), background-color 180ms ease, box-shadow 200ms ease;
  pointer-events: none;
}
.ui-style-segment {
  position: relative;
  z-index: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 30px;
  min-height: 30px;
  padding: 0 4px;
  border: 0;
  border-radius: 9px;
  background: transparent;
  color: var(--mb-text-secondary);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: color 160ms ease;
}
.ui-style-segment:hover:not(.is-active) {
  color: var(--mb-text-primary);
}
.ui-style-segment.is-active {
  color: var(--mb-text-primary);
}
.ui-style-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--dot-color);
  flex: 0 0 auto;
  box-shadow: 0 0 8px color-mix(in srgb, var(--dot-color) 65%, transparent);
}
.ui-style-dot.is-large {
  width: 9px;
  height: 9px;
}
.ui-style-cycle-button {
  display: grid;
  place-items: center;
  width: 38px;
  height: 32px;
  min-height: 32px;
  padding: 0;
  border-radius: 10px;
  border: 1px solid var(--mb-glass-border, rgba(255, 255, 255, 0.24));
  background: var(--mb-frosted-control, rgba(255, 255, 255, 0.28));
  cursor: pointer;
}
</style>
