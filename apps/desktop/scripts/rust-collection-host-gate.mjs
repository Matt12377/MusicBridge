import assert from 'node:assert/strict'
import { buildStoragePolicy } from './build-storage-root.mjs'
import { captureWorkbenchNativeBuild, sealWorkbenchNativeBuild } from './workbench-native-build.mjs'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { hostGateSources } from '../../../scripts/ci/rust-gate-inputs.mjs'
import { copyFile, mkdir, readFile, readdir, realpath, stat, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), repository = path.resolve(desktop, '../..')
const values = process.argv.slice(2), outputArgument = values.find(value => value.startsWith('--output=')), modeArgument = values.find(value => value.startsWith('--mode='))
assert.ok(outputArgument && values.every(value => value === outputArgument || value === modeArgument), '用法：node scripts/rust-collection-host-gate.mjs --output=<外置绝对目录> --mode=build|electron|acceptance')
const appDirectory = outputArgument.slice('--output='.length)
const output = path.join(appDirectory, 'dist'), mode = modeArgument?.slice('--mode='.length) ?? 'build'
assert.ok(path.isAbsolute(output) && ['build', 'electron', 'acceptance'].includes(mode))
const storage = buildStoragePolicy()
storage.check(appDirectory)
storage.check(output)
storage.check(process.env.TMPDIR ?? '', { mustExist: true })
const cacheRoot = process.env.DEV_CACHE_ROOT ?? (storage.hosted ? path.join(storage.root, 'musicbridge-electron/cache') : path.join(storage.root, 'Caches'))
storage.check(cacheRoot)
const env = { ...process.env, MUSIC_BRIDGE_RUST_COLLECTION_HOST_BUILD_ROOT: output, ELECTRON_CACHE: path.join(cacheRoot, 'Electron'),
  electron_config_cache: path.join(cacheRoot, 'Electron'), XDG_CACHE_HOME: cacheRoot, ELECTRON_SKIP_BINARY_DOWNLOAD: '1' }
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
async function run(argv, capture = false) {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { cwd: desktop, env, stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit' })
    let stdout = ''
    child.stdout?.on('data', chunk => { stdout += chunk.toString() })
    child.once('error', reject)
    child.once('close', (code, signal) => code === 0 && signal === null ? resolve(stdout) : reject(new Error(`隔离宿主步骤失败：${path.basename(argv[0])} exit=${code} signal=${signal}`)))
  })
}
const manifestPath = path.join(output, 'artifact-manifest.json')
if (mode === 'build') {
  assert.equal(existsSync(appDirectory), false, '保留旧产物，新的隔离构建必须采用新目录。')
  await mkdir(appDirectory, { mode: 0o700 })
  await mkdir(output, { mode: 0o700 })
  await captureWorkbenchNativeBuild(appDirectory)
  await run([process.execPath, path.join(desktop, 'node_modules/typescript/bin/tsc'), '--noEmit', '-p', 'e2e/rust-collection-host.tsconfig.json'])
  const binaryPath = process.env.MUSIC_BRIDGE_RUST_BINARY ?? '', binarySha256 = process.env.MUSIC_BRIDGE_RUST_SHA256 ?? ''
  assert.ok(path.isAbsolute(binaryPath) && /^[a-f0-9]{64}$/.test(binarySha256))
  assert.equal(hash(await readFile(binaryPath)), binarySha256)
  const sourceSha = (await run(['git', 'rev-parse', 'HEAD'], true)).trim()
  const sources = hostGateSources(repository, 'RUST-009')
  await run([path.join(desktop, 'node_modules/.bin/electron-vite'), 'build', '--config', 'e2e/rust-collection-host.vite.config.ts', '--mode', 'production'])
  await sealWorkbenchNativeBuild(appDirectory)
  for (const name of ['private-rust-collection-main-100-wrapper.mjs', 'private-rust-collection-main-2000-wrapper.mjs', 'private-rust-collection-main-5000-wrapper.mjs', 'private-rust-collection-node-main-wrapper.mjs', 'private-rust-collection-main-host-wrapper.mjs']) {
    await copyFile(path.join(desktop, 'e2e', name), path.join(output, 'main', name))
  }
  await writeFile(path.join(output, 'package.json'), '{"type":"module","private":true}\n')
  await symlink(path.join(desktop, 'node_modules'), path.join(output, 'node_modules'), 'dir')
  const artifacts = []
  async function collect(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name)
      if (entry.isDirectory()) await collect(file)
      else if (entry.isFile()) { const bytes = await readFile(file); artifacts.push({ path: path.relative(output, file), sha256: hash(bytes), bytes: bytes.length }) }
    }
  }
  for (const name of ['main', 'preload', 'renderer']) await collect(path.join(output, name))
  artifacts.push({ path: 'package.json', sha256: hash(await readFile(path.join(output, 'package.json'))), bytes: (await stat(path.join(output, 'package.json'))).size })
  for (const source of sources) assert.equal(hash(await readFile(path.join(repository, source.path))), source.sha256, `构建期间源发生变化：${source.path}`)
  const sourceAggregateSha256 = hash(JSON.stringify(sources))
  await writeFile(manifestPath, JSON.stringify({ schemaVersion: 1, task: 'RUST-009', staticProfiles: [{ profile:'default', maxModels:2000, maxJsonBytes:4194304, binarySha256 },{ profile:'v3-5000', maxModels:5000, maxJsonBytes:8388608, binarySha256 }], sourceSha, sourceShaMeaning: 'git HEAD基线，WIP完整身份另由sourceAggregateSha256绑定', sourceAggregateSha256, binaryPath, binarySha256, sources, artifacts,
    compiledRustConfiguration: '静态编译pin/profile；运行时环境和父消息不能选择Rust', defaultCore: '零options默认Node', output, realServices: 'NOT_RUN' }, null, 2) + '\n')
  console.log(`RUST_COLLECTION_HOST_BUILD_PASS=${manifestPath}`)
}
if (mode === 'electron') {
  assert.ok(existsSync(manifestPath), '真实Electron必须使用本轮完整编译manifest。')
  env.MUSIC_BRIDGE_RUST_COLLECTION_ELECTRON_REPORT = process.env.MUSIC_BRIDGE_RUST_COLLECTION_ELECTRON_REPORT ?? path.join(output, 'electron-report.json')
  await run([process.execPath, '--import', 'tsx', '--test', '--test-concurrency=1', 'electron-gate/rust-collection-host.test.ts'])
  console.log(`RUST_MAIN_ELECTRON_PASS=${env.MUSIC_BRIDGE_RUST_COLLECTION_ELECTRON_REPORT}`)
}

if (mode === 'acceptance') {
  env.MUSIC_BRIDGE_RUST_COLLECTION_ELECTRON_REPORT = process.env.MUSIC_BRIDGE_RUST_COLLECTION_ELECTRON_REPORT ?? path.join(output, 'electron-report.json')
  await run([process.execPath, '--test', '--test-concurrency=1', path.join(repository, 'scripts/ci/test/rust-collection-evidence.test.mjs')])
}
