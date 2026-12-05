import path from 'node:path'
import { captureNativeCue, sealNativeCueBuild } from './native-cue-package.mjs'

export async function buildWorkbenchTestHost({ appDirectory, desktop, config, run }) {
  // 从干净检出构建时，原生工具校验器依赖的 Core 模块须先编译。
  await run([process.execPath, path.join(desktop, 'node_modules/typescript/bin/tsc'),
    '-p', path.resolve(desktop, '../../packages/bridge-core/tsconfig.json')])
  const { captureNativeLibraryWatch, captureNativeLocalAudioTags, sealNativeLibraryWatchBuild,
    sealNativeLocalAudioTagsBuild } = await import('./native-local-audio-tags-package.mjs')
  await captureNativeCue(appDirectory)
  await captureNativeLocalAudioTags(appDirectory)
  await captureNativeLibraryWatch(appDirectory)

  await run([path.join(desktop, 'node_modules/.bin/electron-vite'), 'build', '--config', config, '--mode', 'production'])
  await sealNativeCueBuild(appDirectory)
  await sealNativeLocalAudioTagsBuild(appDirectory)
  await sealNativeLibraryWatchBuild(appDirectory)
}
