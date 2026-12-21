#!/usr/bin/env node
/**
 * Mousa Mac 独立隔离试验入口（MO706-C22 / MO706-C23）。
 *
 * 严格隔离守则：
 * - 复用 `corepack pnpm@10.17.1 dev:desktop --build-only` 生成的外置编译副本，绝不修改源码工作树或 `/Applications/Mousa.app`；
 * - 所有试验数据、SQLite、TLS 身份、成员配置均写入 `/Volumes/LifeWeave/Developer/CommandLine/tmp/musicbridge-isolated-trial-*`，
 *   绝不读写 `~/Library/Application Support/Mousa`、`~/Library/Application Support/Music Bridge for Roon` 或正式 NAS 曲库；
 * - 默认启用 `--use-mock-keychain`（零系统钥匙串读写）、`MUSIC_BRIDGE_CORE_TEST_MODE=1`（零 Roon LAN SOOD / UPnP / 网易云 / 实体硬件副作用）、
 *   关闭 Bonjour `_mousa._tcp` 广播、默认端口 `45399` 并硬拒绝生产默认端口 `45391`；
 * - 与家中 M2 Max 正式日用版 `7.10.11 (271)` 及旧 iPhone 保持完全隔离（独立 serverId、独立 TLS 证书、独立端口、无 mDNS 串扰）。
 *
 * 用法：
 *   node apps/desktop/scripts/one-isolated-desktop-trial.mjs --check-only
 *   node apps/desktop/scripts/one-isolated-desktop-trial.mjs --verify [--port 45399] [--keep-dir]
 *   node apps/desktop/scripts/one-isolated-desktop-trial.mjs --launch [--dir <externalDir>] [--host 127.0.0.1|<LAN_IP>] [--port 45399] [--mobile-off] [--bonjour] [--reconfigure]
 *   node apps/desktop/scripts/one-isolated-desktop-trial.mjs --clean <externalDir>
 */

import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import https from 'node:https'
import { createRequire } from 'node:module'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { desktopBuildPaths, desktopDevChildEnvironment } from '../../../scripts/desktop-dev-workspace.mjs'
import { buildStoragePolicy } from './build-storage-root.mjs'
import { testElectronArguments } from './test-keychain.mjs'

const PRODUCTION_DEFAULT_MOBILE_PORT = 45391
const ISOLATED_DEFAULT_MOBILE_PORT = 45399
const ISOLATED_DIR_PATTERN = /^musicbridge-isolated-trial-[A-Za-z0-9._-]+$/u

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(scriptDir, '../../..')

function isPrivateOrLoopbackIPv4(value) {
  if (typeof value !== 'string' || net.isIP(value) !== 4) return false
  const [a, b] = value.split('.').map(Number)
  return (
    a === 127
    || a === 10
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127)
  )
}

function parseCli(argv) {
  let mode = null
  let dir = null
  let host = '127.0.0.1'
  let port = null
  let mobileOff = false
  let bonjour = false
  let reconfigure = false
  let keepDir = false
  let keychain = 'mock'

  const setMode = (next) => {
    if (mode !== null && mode !== next) {
      throw new Error(`模式参数冲突：不能同时指定 --${mode} 与 --${next}。`)
    }
    mode = next
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--check-only') setMode('check-only')
    else if (arg === '--verify') setMode('verify')
    else if (arg === '--launch') setMode('launch')
    else if (arg === '--clean') {
      setMode('clean')
      if (!argv[i + 1]) throw new Error('--clean 需要指定外置隔离目录路径。')
      dir = argv[++i]
    } else if (arg === '--dir') {
      if (!argv[i + 1]) throw new Error('--dir 需要指定外置隔离目录路径。')
      dir = argv[++i]
    } else if (arg === '--host') {
      if (!argv[i + 1]) throw new Error('--host 需要指定私有 IPv4 或 127.0.0.1。')
      host = argv[++i]
    } else if (arg === '--port') {
      if (!argv[i + 1]) throw new Error('--port 需要指定 1024..65535 的整数端口。')
      port = Number(argv[++i])
    } else if (arg === '--mobile-off') mobileOff = true
    else if (arg === '--bonjour') bonjour = true
    else if (arg === '--reconfigure') reconfigure = true
    else if (arg === '--keep-dir') keepDir = true
    else if (arg === '--keychain=mock') keychain = 'mock'
    else if (arg === '--keychain=system') keychain = 'system'
    else throw new Error(`不支持的参数：${arg}`)
  }

  if (mode === null) {
    throw new Error('请指定运行模式：--check-only | --verify | --launch | --clean <dir>')
  }
  if (!isPrivateOrLoopbackIPv4(host)) {
    throw new Error(`--host 必须为 127.0.0.1 或局域网/Tailscale 私有 IPv4，收到：${host}`)
  }
  if (port !== null) {
    if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) {
      throw new Error(`--port 必须为 1024..65535 整数，收到：${port}`)
    }
    if (port === PRODUCTION_DEFAULT_MOBILE_PORT) {
      throw new Error(`隔离试验禁止占用正式版默认端口 ${PRODUCTION_DEFAULT_MOBILE_PORT}，请改用 ${ISOLATED_DEFAULT_MOBILE_PORT} 或其他空闲端口。`)
    }
  }
  return { mode, dir, host, port, mobileOff, bonjour, reconfigure, keepDir, keychain }
}

function statGuardTarget(targetPath) {
  try {
    const info = fs.lstatSync(targetPath)
    let entries = null
    if (info.isDirectory()) {
      entries = fs.readdirSync(targetPath).sort()
    }
    return {
      exists: true,
      isDirectory: info.isDirectory(),
      size: info.size,
      mtimeMs: Math.trunc(info.mtimeMs),
      entries,
    }
  } catch (error) {
    if (error && error.code === 'ENOENT') return { exists: false }
    throw error
  }
}

function captureProtectedSnapshots() {
  const home = os.homedir()
  return {
    packagedUserData: statGuardTarget(path.join(home, 'Library', 'Application Support', 'Mousa')),
    devLegacyUserData: statGuardTarget(path.join(home, 'Library', 'Application Support', 'Music Bridge for Roon')),
    localAppPlist: statGuardTarget('/Applications/Mousa.app/Contents/Info.plist'),
  }
}

function assertProtectedSnapshotsUnchanged(before, after) {
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    throw new Error(`隔离校验失败：受保护目录或本地应用元数据发生变化。\nbefore=${JSON.stringify(before)}\nafter=${JSON.stringify(after)}`)
  }
}

function inspectExternalBuildWorkspace() {
  const paths = desktopBuildPaths(repoRoot)
  const desktopRoot = path.join(paths.workspace, 'apps/desktop')
  const requiredOutputs = [
    'packages/contracts/dist/index.js',
    'packages/bridge-core/dist/main.js',
    'apps/desktop/dist/main/index.js',
    'apps/desktop/dist/preload/index.cjs',
    'apps/desktop/dist/renderer/index.html',
  ]
  const missingOutputs = requiredOutputs.filter((rel) => !fs.existsSync(path.join(paths.workspace, rel)))

  let openccVersion = null
  let electronExecutable = null
  if (fs.existsSync(path.join(desktopRoot, 'package.json'))) {
    const req = createRequire(path.join(desktopRoot, 'package.json'))
    try {
      req.resolve('opencc-js/t2cn')
      const pkgPath = path.join(desktopRoot, 'node_modules', 'opencc-js', 'package.json')
      openccVersion = fs.existsSync(pkgPath) ? JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version ?? 'resolved' : 'resolved'
    } catch {
      openccVersion = null
    }
    try {
      const electronDir = path.dirname(req.resolve('electron/package.json'))
      const pathTxt = path.join(electronDir, 'path.txt')
      if (fs.existsSync(pathTxt)) {
        const relBin = fs.readFileSync(pathTxt, 'utf8').trim()
        const candidate = path.join(electronDir, 'dist', relBin)
        if (fs.existsSync(candidate)) {
          electronExecutable = paths.policy.check(candidate, { mustExist: true, kind: 'file' })
        }
      }
    } catch {
      electronExecutable = null
    }
  }

  let desktopVersion = null
  let desktopBuildVersion = null
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'apps/desktop/package.json'), 'utf8'))
    desktopVersion = pkg.version ?? null
    desktopBuildVersion = pkg.build?.buildVersion ?? null
  } catch { /* ignore */ }

  return {
    sourceRoot: paths.sourceRoot,
    externalRoot: paths.root,
    workspace: paths.workspace,
    desktopRoot,
    desktopVersion,
    desktopBuildVersion,
    openccVersion,
    electronExecutable,
    missingOutputs,
    ready: missingOutputs.length === 0 && Boolean(openccVersion) && Boolean(electronExecutable),
  }
}

function pickAvailablePort(host, preferredPort) {
  const tryListen = (candidate) => new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.once('error', reject)
    srv.listen(candidate, host, () => {
      const address = srv.address()
      const boundPort = typeof address === 'object' && address ? address.port : candidate
      srv.close((closeErr) => {
        if (closeErr) reject(closeErr)
        else resolve(boundPort)
      })
    })
  })
  return (async () => {
    if (preferredPort !== null) {
      return await tryListen(preferredPort)
    }
    try {
      return await tryListen(ISOLATED_DEFAULT_MOBILE_PORT)
    } catch {
      for (let attempt = 0; attempt < 16; attempt++) {
        const p = await tryListen(0)
        if (p !== PRODUCTION_DEFAULT_MOBILE_PORT && p >= 1024 && p <= 65535) return p
      }
      throw new Error('无法分配避开 45391 的可用端口。')
    }
  })()
}

function validateExternalTrialDir(policy, candidate, { mustExist = false } = {}) {
  const checked = policy.check(candidate, { mustExist, kind: 'directory' })
  const tempRoot = policy.check(path.join(policy.root, 'tmp'))
  if (!checked.startsWith(tempRoot + path.sep)) {
    throw new Error(`隔离试验目录必须位于外置临时根目录之下：${tempRoot}`)
  }
  if (!ISOLATED_DIR_PATTERN.test(path.basename(checked))) {
    throw new Error(`隔离试验目录名必须匹配 ${ISOLATED_DIR_PATTERN}，收到：${path.basename(checked)}`)
  }
  return checked
}

function ensureTrialDirectory(policy, requestedDir, prefixSuffix) {
  const tempRoot = policy.check(path.join(policy.root, 'tmp'))
  fs.mkdirSync(tempRoot, { recursive: true, mode: 0o700 })
  const target = requestedDir
    ? validateExternalTrialDir(policy, requestedDir, { mustExist: false })
    : validateExternalTrialDir(
      policy,
      path.join(tempRoot, `musicbridge-isolated-trial-${prefixSuffix}-${randomBytes(4).toString('hex')}`),
      { mustExist: false },
    )
  fs.mkdirSync(target, { recursive: true, mode: 0o700 })
  fs.chmodSync(target, 0o700)
  return validateExternalTrialDir(policy, target, { mustExist: true })
}

function writeMobileConnectionPref(trialDir, { enabled, host, port, force }) {
  const mobileDir = path.join(trialDir, 'mobile-connection')
  const prefPath = path.join(mobileDir, 'connection.json')
  if (!force && fs.existsSync(prefPath)) return false
  fs.mkdirSync(mobileDir, { recursive: true, mode: 0o700 })
  fs.chmodSync(mobileDir, 0o700)
  const payload = JSON.stringify({ schemaVersion: 1, enabled, host, port }) + '\n'
  fs.writeFileSync(prefPath, payload, { mode: 0o600 })
  fs.chmodSync(prefPath, 0o600)
  return true
}

function acquireTrialLock(trialDir) {
  const lockPath = path.join(trialDir, 'trial.lock.json')
  if (fs.existsSync(lockPath)) {
    try {
      const existing = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
      if (Number.isSafeInteger(existing?.pid) && existing.pid > 0) {
        let alive = true
        try {
          process.kill(existing.pid, 0)
        } catch (err) {
          if (err && err.code === 'ESRCH') alive = false
          else throw err
        }
        if (alive) throw new Error(`该隔离试验目录已有运行中实例（PID ${existing.pid}），请先正常停止。`)
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('已有运行中实例')) throw err
    }
    fs.rmSync(lockPath, { force: true })
  }
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + '\n', { flag: 'wx', mode: 0o600 })
  return () => {
    try { fs.rmSync(lockPath, { force: true }) } catch { /* ignore */ }
  }
}

function buildIsolatedElectronEnv(trialDir, { selfCheck, bonjour }) {
  const env = desktopDevChildEnvironment(process.env)
  delete env.NETEASE_COOKIE
  delete env.CORE_SSH_TARGET
  delete env.MUSIC_BRIDGE_STARTUP_TEST
  delete env.MUSIC_BRIDGE_STARTUP_USER_DATA_DIR
  delete env.MUSIC_BRIDGE_UI_E2E
  delete env.MUSIC_BRIDGE_UI_E2E_USER_DATA_DIR
  delete env.MUSIC_BRIDGE_UI_E2E_OFFLINE
  delete env.MUSIC_BRIDGE_CREDENTIAL_RECOVERY_GATE
  delete env.MUSIC_BRIDGE_CREDENTIAL_COLD_START_STAGE
  delete env.MUSIC_BRIDGE_ISOLATED_TRIAL_BONJOUR
  delete env.MUSIC_BRIDGE_ISOLATED_TRIAL_SELF_CHECK
  delete env.MUSIC_BRIDGE_ISOLATED_TRIAL_AUTO_QUIT
  env.MUSIC_BRIDGE_ISOLATED_TRIAL = '1'
  env.MUSIC_BRIDGE_ISOLATED_TRIAL_USER_DATA_DIR = trialDir
  env.MOUSA_ONE_SYNC = '1'
  if (bonjour) env.MUSIC_BRIDGE_ISOLATED_TRIAL_BONJOUR = '1'
  if (selfCheck) env.MUSIC_BRIDGE_ISOLATED_TRIAL_SELF_CHECK = '1'
  return env
}

function probeHttpsEndpoint(host, port, requestPath) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: host,
        port,
        path: requestPath,
        method: 'GET',
        rejectUnauthorized: false,
        agent: false,
        timeout: 8000,
      },
      (res) => {
        const peerCert = res.socket && typeof res.socket.getPeerCertificate === 'function'
          ? res.socket.getPeerCertificate(true)
          : null
        const certSha256 = peerCert?.raw
          ? createHash('sha256').update(peerCert.raw).digest('hex')
          : null
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            certSha256,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      },
    )
    req.on('timeout', () => req.destroy(new Error(`HTTPS 请求超时：${requestPath}`)))
    req.on('error', reject)
    req.end()
  })
}

async function runClean(policy, dir) {
  const checked = validateExternalTrialDir(policy, dir, { mustExist: true })
  const releaseLock = acquireTrialLock(checked)
  releaseLock()
  fs.rmSync(checked, { recursive: true, force: true })
  const removed = !fs.existsSync(checked)
  if (!removed) throw new Error(`清理失败，目录仍存在：${checked}`)
  console.log(JSON.stringify({
    ok: true,
    mode: 'clean',
    removedDir: checked,
  }, null, 2))
}

async function runCheckOnly(policy, buildInfo, options) {
  const snapshots = captureProtectedSnapshots()
  const port = options.port ?? ISOLATED_DEFAULT_MOBILE_PORT
  const report = {
    ok: buildInfo.ready,
    mode: 'check-only',
    buildWorkspace: buildInfo,
    isolationPolicy: {
      approvedExternalRoot: policy.root,
      trialDirPattern: String(ISOLATED_DIR_PATTERN),
      defaultHost: options.host,
      defaultPort: port,
      forbiddenProductionPort: PRODUCTION_DEFAULT_MOBILE_PORT,
      keychainMode: options.keychain,
      bonjourEnabledByDefault: options.bonjour,
      coreTestModeForced: true,
      homeLanRoonSoodDisabled: true,
      homeLanUpnpDisabled: true,
      neteaseCookieStripped: true,
    },
    protectedBaselineSnapshots: snapshots,
    buildCommandIfNotReady: 'COREPACK_ENABLE_NETWORK=0 corepack pnpm@10.17.1 dev:desktop --build-only',
    verifyCommand: 'node apps/desktop/scripts/one-isolated-desktop-trial.mjs --verify',
    launchCommand: `node apps/desktop/scripts/one-isolated-desktop-trial.mjs --launch --host ${options.host} --port ${port}`,
  }
  console.log(JSON.stringify(report, null, 2))
  if (!buildInfo.ready) process.exitCode = 1
}

async function runVerify(policy, buildInfo, options) {
  if (!buildInfo.ready) {
    throw new Error(`外置编译副本尚未就绪（缺少：${buildInfo.missingOutputs.join(', ') || 'electron/opencc-js'}），请先执行 corepack pnpm@10.17.1 dev:desktop --build-only。`)
  }
  const beforeSnapshots = captureProtectedSnapshots()
  const port = await pickAvailablePort('127.0.0.1', options.port)
  const trialDir = ensureTrialDirectory(policy, options.dir, 'verify')
  const releaseLock = acquireTrialLock(trialDir)
  let child = null
  let verifyResult = null

  try {
    writeMobileConnectionPref(trialDir, { enabled: true, host: '127.0.0.1', port, force: true })
    const electronArgs = testElectronArguments(['dist/main/index.js'], options.keychain)
    const childEnv = buildIsolatedElectronEnv(trialDir, { selfCheck: true, bonjour: false })
    child = spawn(buildInfo.electronExecutable, electronArgs, {
      cwd: buildInfo.desktopRoot,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let stdoutBuf = ''
    let stderrBuf = ''
    let readyPayload = null

    const waitReady = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`等待隔离 Electron 启动超时（45s）。stderr=${stderrBuf.slice(-1000)}`))
      }, 45_000)
      child.stdout.on('data', (chunk) => {
        stdoutBuf += chunk.toString('utf8')
        const lines = stdoutBuf.split('\n')
        stdoutBuf = lines.pop() ?? ''
        for (const line of lines) {
          if (line.startsWith('ISOLATED_TRIAL_READY ')) {
            try {
              readyPayload = JSON.parse(line.slice('ISOLATED_TRIAL_READY '.length))
              clearTimeout(timer)
              resolve(readyPayload)
            } catch (err) {
              clearTimeout(timer)
              reject(err)
            }
          }
        }
      })
      child.stderr.on('data', (chunk) => {
        stderrBuf = (stderrBuf + chunk.toString('utf8')).slice(-8192)
      })
      child.once('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
      child.once('exit', (code, signal) => {
        if (!readyPayload) {
          clearTimeout(timer)
          reject(new Error(`隔离 Electron 提前退出：code=${code} signal=${signal} stderr=${stderrBuf.slice(-1000)}`))
        }
      })
    })

    const ready = await waitReady
    if (ready.userData !== trialDir) {
      throw new Error(`隔离目录不匹配：expected=${trialDir} actual=${ready.userData}`)
    }
    if (ready.state !== 'ready' || ready.host !== '127.0.0.1' || ready.port !== port) {
      throw new Error(`移动 HTTPS 监听状态异常：${JSON.stringify(ready)}`)
    }
    if (!/^server:[0-9a-f-]{36}$/u.test(String(ready.serverId)) || !/^[0-9a-f]{64}$/u.test(String(ready.certificateSha256))) {
      throw new Error(`隔离 TLS 身份无效：${JSON.stringify(ready)}`)
    }
    if (ready.bonjourDisabled !== true) {
      throw new Error('验证模式下 Bonjour 必须保持关闭。')
    }

    const serverProbe = await probeHttpsEndpoint('127.0.0.1', port, '/mobile/v1/server')
    const legacyCapabilitiesProbe = await probeHttpsEndpoint('127.0.0.1', port, '/mobile/v1/capabilities')
    const oneCapabilitiesProbe = await probeHttpsEndpoint('127.0.0.1', port, '/mobile/v1/one/capabilities')
    if (oneCapabilitiesProbe.certSha256 !== ready.certificateSha256 || serverProbe.certSha256 !== ready.certificateSha256) {
      throw new Error(`TLS 证书指纹不匹配：expected=${ready.certificateSha256} actual=${oneCapabilitiesProbe.certSha256}`)
    }
    if (serverProbe.status !== 200) {
      throw new Error(`GET /mobile/v1/server 状态异常：status=${serverProbe.status}`)
    }
    const serverInfo = JSON.parse(serverProbe.body)
    if (serverInfo.serverId !== ready.serverId || !String(serverInfo.displayName ?? '').startsWith('Mousa Trial · ')) {
      throw new Error(`隔离服务身份未区分：${serverProbe.body}`)
    }
    if (oneCapabilitiesProbe.status !== 401 || legacyCapabilitiesProbe.status !== 401) {
      throw new Error(`未鉴权保护异常：oneCapabilities=${oneCapabilitiesProbe.status} legacyCapabilities=${legacyCapabilitiesProbe.status}`)
    }

    const expectedIsolatedFiles = {
      oneSyncSqlite: fs.existsSync(path.join(trialDir, 'data', 'mousa-one-sync.v1.sqlite')),
      mobileIdentity: fs.existsSync(path.join(trialDir, 'mobile-connection', 'identity', 'identity.json')),
      mobileConnectionPref: fs.existsSync(path.join(trialDir, 'mobile-connection', 'connection.json')),
    }
    if (!expectedIsolatedFiles.oneSyncSqlite || !expectedIsolatedFiles.mobileIdentity || !expectedIsolatedFiles.mobileConnectionPref) {
      throw new Error(`隔离目录内必需文件缺失：${JSON.stringify(expectedIsolatedFiles)}`)
    }

    const exitPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('发送 SIGTERM 后 20 秒内未完成优雅关闭。')), 20_000)
      child.once('close', (code, signal) => {
        clearTimeout(timer)
        resolve({ code, signal })
      })
    })
    child.kill('SIGTERM')
    const exitInfo = await exitPromise
    child = null
    if (exitInfo.code !== 0 || exitInfo.signal !== null) {
      throw new Error(`隔离 Electron 退出异常：code=${exitInfo.code} signal=${exitInfo.signal}`)
    }

    const afterSnapshots = captureProtectedSnapshots()
    assertProtectedSnapshotsUnchanged(beforeSnapshots, afterSnapshots)

    releaseLock()
    let rolledBack = false
    if (!options.keepDir) {
      fs.rmSync(trialDir, { recursive: true, force: true })
      rolledBack = !fs.existsSync(trialDir)
      if (!rolledBack) throw new Error(`回退清理失败，目录仍存在：${trialDir}`)
    }

    verifyResult = {
      ok: true,
      mode: 'verify',
      workspace: buildInfo.workspace,
      trialDir,
      rolledBack,
      keychainMode: options.keychain,
      ready,
      httpsProbes: {
        serverInfoStatus: serverProbe.status,
        serverDisplayName: serverInfo.displayName,
        legacyCapabilitiesStatus: legacyCapabilitiesProbe.status,
        oneCapabilitiesStatus: oneCapabilitiesProbe.status,
        tlsCertPinnedMatch: true,
      },
      isolatedFilesVerified: expectedIsolatedFiles,
      gracefulShutdown: exitInfo,
      protectedBaselinesUnchanged: true,
    }
    console.log(`ISOLATED_TRIAL_VERIFY_PASS ${JSON.stringify(verifyResult)}`)
  } catch (error) {
    if (child && child.exitCode === null) {
      try { child.kill('SIGKILL') } catch { /* ignore */ }
    }
    releaseLock()
    if (!options.keepDir) {
      try { fs.rmSync(trialDir, { recursive: true, force: true }) } catch { /* ignore */ }
    }
    throw error
  }
}

async function runLaunch(policy, buildInfo, options) {
  if (!buildInfo.ready) {
    throw new Error(`外置编译副本尚未就绪，请先执行 corepack pnpm@10.17.1 dev:desktop --build-only。`)
  }
  const port = options.port ?? ISOLATED_DEFAULT_MOBILE_PORT
  const trialDir = ensureTrialDirectory(policy, options.dir, 'session')
  const releaseLock = acquireTrialLock(trialDir)
  writeMobileConnectionPref(trialDir, {
    enabled: !options.mobileOff,
    host: options.host,
    port,
    force: options.reconfigure,
  })
  const electronArgs = testElectronArguments(['dist/main/index.js'], options.keychain)
  const childEnv = buildIsolatedElectronEnv(trialDir, { selfCheck: false, bonjour: options.bonjour })

  console.log(JSON.stringify({
    mode: 'launch',
    workspace: buildInfo.workspace,
    trialDir,
    mobileHttps: options.mobileOff ? 'disabled' : `https://${options.host}:${port}`,
    bonjour: options.bonjour ? 'enabled (Mousa Trial prefix)' : 'disabled',
    keychainMode: options.keychain,
    coreMode: 'MUSIC_BRIDGE_CORE_TEST_MODE=1 (no LAN Roon/UPnP/NetEase/hardware)',
    shutdownHint: '按 Ctrl+C 或 Cmd+Q 优雅退出',
    rollbackCommand: `node apps/desktop/scripts/one-isolated-desktop-trial.mjs --clean ${trialDir}`,
  }, null, 2))

  const child = spawn(buildInfo.electronExecutable, electronArgs, {
    cwd: buildInfo.desktopRoot,
    env: childEnv,
    stdio: 'inherit',
  })
  const forward = (signal) => {
    if (child.exitCode === null) child.kill(signal)
  }
  process.on('SIGINT', forward)
  process.on('SIGTERM', forward)

  try {
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (exitCode, signal) => {
        if (signal) resolve(signal === 'SIGINT' ? 130 : 143)
        else resolve(exitCode ?? 0)
      })
    })
    process.exitCode = code
  } finally {
    process.off('SIGINT', forward)
    process.off('SIGTERM', forward)
    releaseLock()
  }
}

async function main() {
  const options = parseCli(process.argv.slice(2))
  const policy = buildStoragePolicy()
  if (options.mode === 'clean') {
    await runClean(policy, options.dir)
    return
  }
  const buildInfo = inspectExternalBuildWorkspace()
  if (options.mode === 'check-only') {
    await runCheckOnly(policy, buildInfo, options)
  } else if (options.mode === 'verify') {
    await runVerify(policy, buildInfo, options)
  } else if (options.mode === 'launch') {
    await runLaunch(policy, buildInfo, options)
  }
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
