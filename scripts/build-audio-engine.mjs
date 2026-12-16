import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptPath = fileURLToPath(import.meta.url)
const root = path.resolve(path.dirname(scriptPath), '..')
const args = new Set(process.argv.slice(2))
const runTests = args.has('--test')
const requireNative = args.has('--require-native')

// Strictly prefer external storage tmp volume (aligned with build-storage-root.mjs)
const externalTmp = '/Volumes/LifeWeave/Developer/CommandLine/tmp'
const tmpRoot = existsSync(externalTmp)
  ? externalTmp
  : (process.env.TMPDIR && existsSync(process.env.TMPDIR) ? process.env.TMPDIR : '/tmp')

const sourceDir = path.join(root, 'native/audio-engine')
const outDir = path.join(root, 'apps/desktop/native/audio-engine/darwin-arm64')
const binPath = path.join(outDir, 'bin/mousa-audio-engine')
const manifestPath = path.join(outDir, 'manifest.json')
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')

if (process.platform !== 'darwin' || process.arch !== 'arm64') {
  if (requireNative) {
    throw new Error('mousa-audio-engine 仅支持 darwin-arm64 构建。')
  }
  console.log(JSON.stringify({ ok: true, skipped: true, reason: `non-darwin-arm64 (${process.platform}-${process.arch})` }))
  process.exit(0)
}

const sourceFiles = [
  ...readdirSync(sourceDir)
    .filter((name) => /\.(?:cpp|hpp)$/u.test(name))
    .sort()
    .map((name) => `native/audio-engine/${name}`),
  'scripts/build-audio-engine.mjs',
]

const sourceSha256 = sha(
  sourceFiles.map((rel) => `${rel}\0${sha(readFileSync(path.join(root, rel)))}\n`).join(''),
)

const units = [
  'native/audio-engine/pro_tone_dsp.cpp',
  'native/audio-engine/dsp_pipeline.cpp',
  'native/audio-engine/loudness_analyzer.cpp',
  'native/audio-engine/audio_decoder.cpp',
  'native/audio-engine/coreaudio_output.cpp',
  'native/audio-engine/lpcm_stream_output.cpp',
  'native/audio-engine/main.cpp',
].map((rel) => path.join(root, rel))

const work = mkdtempSync(path.join(tmpRoot, 'mousa-audio-engine-'))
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
      throw new Error(`mousa-audio-engine 禁止链接第三方动态库: ${libPath}`)
    }
  }
}

try {
  const sdk = run('xcrun', ['--sdk', 'macosx', '--show-sdk-path']).trim()
  const baseFlags = [
    '-std=c++20',
    '-O2',
    '-Wall',
    '-Wextra',
    '-Werror',
    '-pthread',
    '-arch',
    'arm64',
    '-mmacosx-version-min=13.0',
    '-isysroot',
    sdk,
  ]
  const frameworks = [
    '-framework', 'CoreAudio',
    '-framework', 'AudioToolbox',
    '-framework', 'CoreFoundation',
    '-framework', 'Accelerate',
  ]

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
    const tmpBin = path.join(work, 'mousa-audio-engine')
    run('xcrun', ['clang++', ...baseFlags, ...units, ...frameworks, '-o', tmpBin])
    verifyZeroThirdPartyLibs(tmpBin)
    const binaryBytes = readFileSync(tmpBin)
    // Atomic same-directory rename so running arm64 processes never hit Mach-O page SIGKILL
    const stagedBin = `${binPath}.staging.${process.pid}`
    writeFileSync(stagedBin, binaryBytes, { mode: 0o755 })
    renameSync(stagedBin, binPath)

    const manifest = {
      schemaVersion: 1,
      engineId: 'mousa-audio-engine',
      engineVersion: '2.0.0',
      platform: 'darwin',
      arch: 'arm64',
      sourceSha256,
      binarySha256: sha(binaryBytes),
      binaryRelativePath: 'bin/mousa-audio-engine',
    }
    const stagedManifest = `${manifestPath}.staging.${process.pid}`
    writeFileSync(stagedManifest, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o644 })
    renameSync(stagedManifest, manifestPath)
  }

  if (runTests) {
    const testBin = path.join(work, 'dsp-tests')
    const testUnits = [
      'native/audio-engine/pro_tone_dsp.cpp',
      'native/audio-engine/dsp_pipeline.cpp',
      'native/audio-engine/loudness_analyzer.cpp',
      'native/audio-engine/audio_decoder.cpp',
      'native/audio-engine/lpcm_stream_output.cpp',
      'native/audio-engine/tests/dsp_tests.cpp',
    ].map((rel) => path.join(root, rel))
    run('xcrun', ['clang++', ...baseFlags, ...testUnits, ...frameworks, '-o', testBin])
    const testOut = run(testBin, [work])
    process.stdout.write(testOut)
  }

  console.log(JSON.stringify({ ok: true, rebuilt, sourceSha256, binPath }))
} finally {
  rmSync(work, { recursive: true, force: true })
}
