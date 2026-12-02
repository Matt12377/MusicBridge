import { startPrivateTestCore } from './private-test-core-entry.js'

// 后续完整 085 隔离验证专用；仅软件合成后端，不枚举或打开 HAL。
startPrivateTestCore('full-synthetic', import.meta.url)
