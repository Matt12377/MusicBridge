import { captureNativeCue, sealNativeCueBuild } from './native-cue-package.mjs'
import {
  captureNativeLibraryWatch, captureNativeLocalAudioTags,
  sealNativeLibraryWatchBuild, sealNativeLocalAudioTagsBuild,
} from './native-local-audio-tags-package.mjs'

// Vite 会重建 dist。编译前记录工具身份，编译完成后把同一份身份交给 Main。
export async function captureWorkbenchNativeBuild(appDirectory) {
  await captureNativeCue(appDirectory)
  await captureNativeLocalAudioTags(appDirectory)
  await captureNativeLibraryWatch(appDirectory)
}

export async function sealWorkbenchNativeBuild(appDirectory) {
  await sealNativeCueBuild(appDirectory)
  await sealNativeLocalAudioTagsBuild(appDirectory)
  await sealNativeLibraryWatchBuild(appDirectory)
}
