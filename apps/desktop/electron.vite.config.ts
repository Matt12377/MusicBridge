import { defineConfig, type UserConfig } from 'electron-vite'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { captureNativeConverter } from './scripts/native-converter-package.mjs'
import { captureNativeMobileConverter } from './scripts/native-mobile-converter-package.mjs'
import { captureNativeOutput } from './scripts/native-output-package.mjs'
import { captureNativeOutputDevice } from './scripts/native-output-device-package.mjs'
import { captureNativeRust } from './scripts/native-rust-package.mjs'
import { createRendererConfig } from './electron.renderer.config.js'
import { captureNativeMediaWorker } from './scripts/native-media-worker-package.mjs'
import { captureLocalAuditImplementation } from './scripts/local-audit-implementation.mjs'

const currentDirectory = path.dirname(fileURLToPath(import.meta.url))
const converterBuild = await captureNativeConverter(currentDirectory)
const mobileConverterBuild = await captureNativeMobileConverter(currentDirectory)
const outputBuild = await captureNativeOutput(currentDirectory)
const rustBuild = await captureNativeRust(currentDirectory)
const mediaWorkerBuild = await captureNativeMediaWorker(currentDirectory, { requireRelease: false })
const localAuditImplementation = await captureLocalAuditImplementation(path.resolve(currentDirectory, '../..'))
const previousAuditImplementation = await captureLocalAuditImplementation(path.resolve(currentDirectory, '../..'), true)

export default defineConfig(async ({ mode }): Promise<UserConfig> => {
  // electron-vite 在加载配置模块时临时写入源码目录；进入工厂后该文件已移除，可以核验真实提交。
  const outputDeviceBuild = await captureNativeOutputDevice(currentDirectory)
  return {
    main: {
      define: {
        __MUSIC_BRIDGE_PREVIOUS_AUDIT_VERSION__: JSON.stringify(previousAuditImplementation),
        __MUSIC_BRIDGE_LOCAL_AUDIT_VERSION__: JSON.stringify(localAuditImplementation),
        __MUSIC_BRIDGE_COLLECTION_READONLY_DIAGNOSTICS__: 'false',
        __MUSIC_BRIDGE_COLLECTION_SCALE_DIAGNOSTICS__: 'false',
        __MUSIC_BRIDGE_COLLECTION_SCALE_MODELS__: 'null',
        __MUSIC_BRIDGE_COLLECTION_READONLY_PROBE_EXPECTATION__: 'null',
        __MUSIC_BRIDGE_RUST_MANIFEST_SHA256__: JSON.stringify(rustBuild.manifestSha256),
        __MUSIC_BRIDGE_MEDIA_WORKER_SHA256__: JSON.stringify(mediaWorkerBuild.binarySha256),
        __MUSIC_BRIDGE_PACKAGED_RENDERER_DIAGNOSTICS__: 'false',
        __MUSIC_BRIDGE_PACKAGED_ROUTE_DIAGNOSTICS__: 'false',
        // 普通构建默认关闭；只有本轮私有诊断构建显式指定once才领取一条Range。
        __MUSIC_BRIDGE_PRIVATE_DESKTOP_ARTWORK__: JSON.stringify(process.env.MUSIC_BRIDGE_PRIVATE_DESKTOP_ARTWORK_BUILD === 'once'),
        __MUSIC_BRIDGE_PRIVATE_MOBILE_RANGE_TIMING__: JSON.stringify(process.env.MUSIC_BRIDGE_PRIVATE_MOBILE_RANGE_TIMING_BUILD === 'once'),
        __MUSIC_BRIDGE_DEVELOPMENT_BUILD__: JSON.stringify(mode === 'development'),
        __MUSIC_BRIDGE_FFMPEG_MANIFEST_SHA256__: JSON.stringify(converterBuild.manifestSha256),
        __MUSIC_BRIDGE_MOBILE_FFMPEG_MANIFEST_SHA256__: JSON.stringify(mobileConverterBuild.manifestSha256),
        __MUSIC_BRIDGE_OUTPUT_MANIFEST_SHA256__: JSON.stringify(outputBuild.manifestSha256),
        __MUSIC_BRIDGE_OUTPUT_DEVICE_MANIFEST_SHA256__: JSON.stringify(outputDeviceBuild.manifestSha256),
        __MUSIC_BRIDGE_OUTPUT_DEVICE_CANDIDATE__: JSON.stringify(outputDeviceBuild.candidate),
      },
      // 标签解析已切到带SHA固定身份的原生媒体Worker，不再改写旧JS Worker URL。
      plugins: [{
        name: 'fixed-converter-build-identity',
        generateBundle() {
          this.emitFile({ type: 'asset', fileName: 'converter-build.json', source: JSON.stringify(converterBuild) + '\n' })
          this.emitFile({ type: 'asset', fileName: 'mobile-converter-build.json', source: JSON.stringify(mobileConverterBuild) + '\n' })
          this.emitFile({ type: 'asset', fileName: 'output-build.json', source: JSON.stringify(outputBuild) + '\n' })
          this.emitFile({ type: 'asset', fileName: 'output-device-build.json', source: JSON.stringify(outputDeviceBuild) + '\n' })
          this.emitFile({ type: 'asset', fileName: 'rust-core-build.json', source: JSON.stringify(rustBuild) + '\n' })
          this.emitFile({ type: 'asset', fileName: 'media-worker-build.json', source: JSON.stringify(mediaWorkerBuild) + '\n' })
        },
      }],
      build: {
        outDir: 'dist/main',
        rollupOptions: {
          input: {
            index: path.join(currentDirectory, 'src/main/index.ts'),
            core: path.join(currentDirectory, 'src/main/core-entry.ts'),
            'dataset-owner': path.join(currentDirectory, 'src/main/dataset-owner-entry.ts'),
            'mobile-sql-worker-entry': path.join(currentDirectory, '../../packages/bridge-core/src/collection/local-album-browser/mobile-sql-worker-entry.ts'),
            'mobile-playback-state-worker-entry': path.join(currentDirectory, 'src/main/mobile-playback-state-worker-entry.ts'),
            'chunks/cue-sidecar-worker': path.join(currentDirectory, '../../packages/bridge-core/src/library/cue-sidecar-worker.ts'),
            'chunks/cue-sidecar-bulk-worker': path.join(currentDirectory, '../../packages/bridge-core/src/library/cue-sidecar-bulk-worker.ts'),
            'spreadsheet-worker': path.join(currentDirectory, '../../packages/bridge-core/src/collection/spreadsheet-worker.ts'),
          },
          output: {
            entryFileNames: '[name].js',
          },
        },
      },
    },
    preload: {
      build: {
        // 沙盒只能 require Electron；纯合同诊断代码随 Preload 一起打包。
        externalizeDeps: { exclude: ['@music-bridge/contracts'] },
        outDir: 'dist/preload',
        rollupOptions: {
          output: {
            format: 'cjs',
            entryFileNames: 'index.cjs',
          },
        },
      },
    },
    renderer: createRendererConfig(),
  }
})
