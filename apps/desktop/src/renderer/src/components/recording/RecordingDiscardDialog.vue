<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, useId } from 'vue'

defineProps<{ title: string; description: string; discardLabel: string }>()
defineEmits<{ keep: []; discard: [] }>()

const dialog = ref<HTMLDialogElement>()
const titleId = useId()
const descriptionId = useId()
onMounted(() => dialog.value?.showModal())
onBeforeUnmount(() => dialog.value?.close())
</script>

<template>
  <dialog ref="dialog" class="recording-discard-dialog" role="alertdialog" :aria-labelledby="titleId" :aria-describedby="descriptionId" @cancel.prevent.stop="$emit('keep')">
    <h3 :id="titleId">{{ title }}</h3>
    <p :id="descriptionId">{{ description }}</p>
    <div class="dialog-actions">
      <button type="button" autofocus @click="$emit('keep')">继续编辑</button>
      <button type="button" @click="$emit('discard')">{{ discardLabel }}</button>
    </div>
  </dialog>
</template>

<style scoped>
.recording-discard-dialog {
  box-sizing: border-box;
  width: min(440px, calc(100vw - 32px));
  max-height: calc(100vh - 32px);
  margin: auto;
  padding: 24px;
  border: 1px solid var(--mb-glass-border);
  border-radius: 16px;
  color: var(--mb-text-primary);
  background: var(--mb-bg-base);
  box-shadow: 0 16px 60px rgb(0 0 0 / 24%);
}
.recording-discard-dialog::backdrop { background: rgb(0 0 0 / 42%); }
h3 { margin: 0; font-size: 18px; }
p { margin: 12px 0 20px; color: var(--mb-text-secondary); font-size: 14px; line-height: 1.6; }
.dialog-actions { display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 8px; }
button {
  min-height: 40px;
  padding: 8px 12px;
  border: 1px solid var(--mb-glass-border);
  border-radius: 8px;
  color: inherit;
  background: var(--mb-bg-elevated);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}
button:hover, button:focus-visible { border-color: var(--mb-accent); }
button:focus-visible { outline: 2px solid var(--mb-accent); outline-offset: 2px; }
</style>
