import { types } from 'node:util'

// 隔离宿主可以接收生产启动信封，但合成场景不装载真实的 CUE、标签或目录监听工具。
export function validatePrivateBootstrap(message) {
  const invalid = () => { throw new Error('隔离宿主启动消息无效。') }
  function fields(value, allowed) {
    if (!value || typeof value !== 'object' || types.isProxy(value)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) invalid()
    const descriptors = Object.getOwnPropertyDescriptors(value)
    if (Reflect.ownKeys(descriptors).some(key => !allowed.includes(key)
      || !descriptors[key].enumerable || !Object.hasOwn(descriptors[key], 'value'))) invalid()
    return descriptors
  }
  const envelope = fields(message, ['type', 'playbackEventProtocol', 'relocationMainPort', 'localWorkbenchNative'])
  if (envelope.type?.value !== 'musicbridge.core.port'
    || (envelope.playbackEventProtocol?.value !== undefined && envelope.playbackEventProtocol.value !== 'compact-v1')
    || (envelope.relocationMainPort?.value !== undefined && envelope.relocationMainPort.value !== 'local-relocation-main-port-v1')) invalid()
  if (envelope.localWorkbenchNative) {
    const tools = fields(envelope.localWorkbenchNative.value, ['cue', 'tags', 'watch'])
    if (tools.cue?.value !== null || tools.tags?.value !== null || tools.watch?.value !== null) invalid()
  }
}
