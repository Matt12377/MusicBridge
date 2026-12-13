<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, watch } from 'vue'
import { useLocalSourceWrites } from '../../../../../../src/renderer/src/composables/application/useLocalSourceWrites.js'
const emit = defineEmits<{ change: [enabled: boolean] }>()
const writes = useLocalSourceWrites({ api: globalThis.window?.musicBridge ?? {} })
const enabled = computed(() => !!writes.context.value?.policy.enabled && !writes.context.value.policy.draining && !writes.unknown.value && !writes.datasetChanged.value)
watch(enabled, value => emit('change', value), { immediate: true })
onMounted(() => { void writes.open(null, '保存同步歌词') })
onBeforeUnmount(() => writes.dispose())
</script>
<template>
  <div v-if="!enabled" class="workbench-controls" aria-label="歌词文件写入权限">
    <span>{{ writes.loading.value ? '正在核对源文件写入权限…' : writes.context.value ? '保存同名 LRC 需要开启源文件写入。' : '尚未取得源文件写入状态。' }}</span>
    <button v-if="writes.context.value && !writes.context.value.policy.enabled" type="button" :disabled="writes.busy.value || writes.unknown.value || writes.datasetChanged.value" @click="writes.setPolicy(true)">允许源文件写入</button>
    <button v-else-if="!writes.loading.value" type="button" @click="writes.open(null, '保存同步歌词')">重新核对权限</button>
    <span v-if="writes.error.value" role="alert">{{ writes.error.value }}</span>
  </div>
</template>
