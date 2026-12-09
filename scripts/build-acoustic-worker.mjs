import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptPath = fileURLToPath(import.meta.url)
const root = path.resolve(path.dirname(scriptPath), '..')
const args = new Set(process.argv.slice(2))
const runTests = args.has('--test')
const requireNative = args.has('--require-native')

const externalTmp = '/Volumes/LifeWeave/Developer/CommandLine/tmp'
const tmpRoot = existsSync(externalTmp)
  ? externalTmp
  : (process.env.TMPDIR && existsSync(process.env.TMPDIR) ? process.env.TMPDIR : '/tmp')

const sourceFile = path.join(root, 'native/acoustic-worker/Sources/main.swift')
const outDir = path.join(root, 'apps/desktop/native/acoustic-worker/darwin-arm64')
const binPath = path.join(outDir, 'bin/mousa-acoustic-worker')
const manifestPath = path.join(outDir, 'manifest.json')
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')

if (process.platform !== 'darwin' || process.arch !== 'arm64') {
  if (requireNative) {
    throw new Error('mousa-acoustic-worker 仅支持 darwin-arm64 构建。')
  }
  console.log(JSON.stringify({ ok: true, skipped: true, reason: `non-darwin-arm64 (${process.platform}-${process.arch})` }))
  process.exit(0)
}

const sourceSha256 = sha(
  [
    `native/acoustic-worker/Sources/main.swift\0${sha(readFileSync(sourceFile))}\n`,
    `scripts/build-acoustic-worker.mjs\0${sha(readFileSync(scriptPath))}\n`,
  ].join(''),
)

const work = mkdtempSync(path.join(tmpRoot, 'mousa-acoustic-worker-'))
const env = { ...process.env, TMPDIR: work, CLANG_MODULE_CACHE_PATH: path.join(work, 'module-cache') }

function run(command, argv) {
  const res = spawnSync(command, argv, { cwd: root, env, encoding: 'utf8' })
  if (res.status !== 0) {
    throw new Error(`命令失败 ${command}: ${res.stderr || res.stdout || res.status}`)
  }
  return res.stdout
}

function verifyZeroThirdPartyLibs(binaryFile) {
  const otoolOut = run('otool', ['-L', binaryFile])
  const lines = otoolOut.split('\n').slice(1).map((l) => l.trim()).filter(Boolean)
  for (const line of lines) {
    const libPath = line.split(/\s+/u)[0] ?? ''
    const allowed =
      libPath.startsWith('/System/Library/Frameworks/') ||
      libPath.startsWith('/usr/lib/')
    if (!allowed) {
      throw new Error(`mousa-acoustic-worker 禁止链接第三方动态库: ${libPath}`)
    }
  }
}

try {
  const sdk = run('xcrun', ['--sdk', 'macosx', '--show-sdk-path']).trim()
  let rebuilt = true
  if (existsSync(manifestPath) && existsSync(binPath) && !args.has('--force')) {
    try {
      const existing = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (existing.sourceSha256 === sourceSha256 && existing.binarySha256 === sha(readFileSync(binPath))) {
        rebuilt = false
      }
    } catch {
      // rebuild
    }
  }

  if (rebuilt) {
    mkdirSync(path.dirname(binPath), { recursive: true })
    const tmpBin = path.join(work, 'mousa-acoustic-worker')
    run('swiftc', [
      '-O',
      '-target', 'arm64-apple-macosx13.0',
      '-sdk', sdk,
      '-framework', 'Foundation',
      '-framework', 'Accelerate',
      '-framework', 'AVFoundation',
      '-framework', 'CoreML',
      '-lsqlite3',
      sourceFile,
      '-o', tmpBin,
    ])
    verifyZeroThirdPartyLibs(tmpBin)
    const binaryBytes = readFileSync(tmpBin)
    const stagedBin = `${binPath}.staging.${process.pid}`
    writeFileSync(stagedBin, binaryBytes, { mode: 0o755 })
    renameSync(stagedBin, binPath)

    const manifest = {
      schemaVersion: 1,
      name: 'mousa-acoustic-worker',
      platform: 'darwin-arm64',
      binarySha256: sha(binaryBytes),
      sourceSha256,
      sizeBytes: binaryBytes.byteLength,
      builtAt: new Date().toISOString(),
    }
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  }

  let selfTest = null
  if (runTests) {
    const out = run(binPath, ['--self-test'])
    selfTest = JSON.parse(out.trim())
    if (!selfTest.ok) {
      throw new Error(`mousa-acoustic-worker --self-test 失败: ${out}`)
    }
  }

  console.log(JSON.stringify({ ok: true, rebuilt, binPath, manifestPath, ...(selfTest ? { selfTest } : {}) }))
} finally {
  rmSync(work, { recursive: true, force: true })
}
