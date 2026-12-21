import {
  REMOTE_CORE_LOCAL_PORT_PAIRS,
  REMOTE_CORE_STREAM_PORT_CANDIDATES,
  type RemoteCoreLocalPortProfile,
  type RemoteCoreMode,
} from '@music-bridge/contracts'
import path from 'node:path'
import { DEFAULT_LOCAL_CORE_PORTS, LocalCorePortError, parseLocalCorePort, type LocalCorePorts } from './local-core-ports.js'

const CORE_RUNTIME_ENV_KEYS = [
  'NODE_ENV',
  'BRIDGE_CONTROL_HOST',
  'BRIDGE_CONTROL_PORT',
  'BRIDGE_STREAM_HOST',
  'BRIDGE_STREAM_PORT',
  'BRIDGE_PUBLIC_STREAM_BASE_URL',
  'NETEASE_DEFAULT_QUALITY',
  'LOG_LEVEL',
  'MUSIC_BRIDGE_PERFORMANCE_TRACE',
  'ENABLE_GENERAL_UNBLOCK',
  'ENABLE_PROXY',
  'ENABLE_RANDOM_CN_IP',
] as const

export interface CoreEnvironmentOptions {
  startupTest: boolean
  uiE2e: boolean
  isolatedTrial?: boolean
  coreCrashGate: boolean
  roonTimeGate?: boolean
  roonBrowseGate?: boolean
  roonImageGate?: boolean
  libraryReadTrace?: boolean
  remoteCoreMode?: RemoteCoreMode
  remoteStreamPort?: number
  remoteLocalPorts?: RemoteCoreLocalPorts
  localCorePorts?: Readonly<LocalCorePorts>
  dataDirectory?: string
}

const REMOTE_STREAM_PORT_SET = new Set(REMOTE_CORE_STREAM_PORT_CANDIDATES)

export interface RemoteCoreLocalPorts {
  controlPort: number
  streamPort: number
}

export function resolveRemoteCoreLocalPorts(parent: NodeJS.ProcessEnv): RemoteCoreLocalPorts {
  const profile = (parent.MUSIC_BRIDGE_REMOTE_LOCAL_PORT_PROFILE?.trim() || 'default') as RemoteCoreLocalPortProfile
  const ports = REMOTE_CORE_LOCAL_PORT_PAIRS[profile]
  if (!ports) throw new Error('INVALID_REMOTE_LOCAL_PORT_PROFILE')
  return ports
}

function isRoonTimeGatePath(value: string | undefined): value is string {
  return value !== undefined && /^\/tmp\/musicbridge-roon-time-gate-[A-Za-z0-9._-]+\.jsonl$/.test(value)
}

function isRoonBrowseGatePath(value: string | undefined): value is string {
  return value !== undefined && /^(?:\/tmp|\/Volumes\/LifeWeave\/Developer\/CommandLine\/tmp)\/musicbridge-roon-browse-gate-[A-Za-z0-9._-]+\.jsonl$/.test(value)
}

function isRoonImageGatePath(value: string | undefined): value is string {
  return value !== undefined && /^\/tmp\/musicbridge-roon-image-gate-[A-Za-z0-9._-]+\.jsonl$/.test(value)
}

export function buildCoreEnvironment(
  parent: NodeJS.ProcessEnv,
  options: CoreEnvironmentOptions,
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {}
  for (const key of CORE_RUNTIME_ENV_KEYS) {
    const value = parent[key]
    if (value !== undefined) environment[key] = value
  }
  if (options.libraryReadTrace !== undefined) environment.MUSIC_BRIDGE_LIBRARY_READ_TRACE = options.libraryReadTrace ? '1' : '0'

  if (options.dataDirectory !== undefined) {
    if (
      options.dataDirectory.length === 0
      || options.dataDirectory.length > 1_024
      || !path.isAbsolute(options.dataDirectory)
      || options.dataDirectory.includes('\0')
    ) {
      throw new Error('Core data directory must be a bounded absolute path')
    }
    environment.MUSIC_BRIDGE_DATA_DIRECTORY = options.dataDirectory
  }

  if (options.startupTest || options.uiE2e || options.isolatedTrial) {
    environment.NODE_ENV = 'test'
    environment.MUSIC_BRIDGE_CORE_TEST_MODE = '1'
    if (options.uiE2e) {
      environment.MUSIC_BRIDGE_UI_E2E = '1'
      if (parent.MUSIC_BRIDGE_BUNDLED_CONVERTER_GATE === '1') environment.MUSIC_BRIDGE_BUNDLED_CONVERTER_GATE = '1'
      if (parent.MUSIC_BRIDGE_BUNDLED_OUTPUT_GATE === '1') environment.MUSIC_BRIDGE_BUNDLED_OUTPUT_GATE = '1'
      if (parent.MUSIC_BRIDGE_MOBILE_DSD_BACKEND_GATE === '1') environment.MUSIC_BRIDGE_MOBILE_DSD_BACKEND_GATE = '1'
      if (parent.MUSIC_BRIDGE_SYNTHETIC_ROON_LIBRARY === '1') environment.MUSIC_BRIDGE_SYNTHETIC_ROON_LIBRARY = '1'
      const syntheticAccountMode = parent.MUSIC_BRIDGE_SYNTHETIC_ACCOUNT_MODE
      if (syntheticAccountMode === 'profile-unavailable' || syntheticAccountMode === 'expired') {
        environment.MUSIC_BRIDGE_SYNTHETIC_ACCOUNT_MODE = syntheticAccountMode
      }
    }
    if (options.coreCrashGate) {
      environment.MUSIC_BRIDGE_CORE_CRASH_PROBE = '1'
      const crashDelay = parent.MUSIC_BRIDGE_CORE_CRASH_DELAY_MS
      if (crashDelay !== undefined) environment.MUSIC_BRIDGE_CORE_CRASH_DELAY_MS = crashDelay
    }
  }

  if (options.roonTimeGate && isRoonTimeGatePath(parent.MUSIC_BRIDGE_ROON_TIME_GATE_PATH)) {
    environment.MUSIC_BRIDGE_ROON_TIME_GATE = '1'
    environment.MUSIC_BRIDGE_ROON_TIME_GATE_PATH = parent.MUSIC_BRIDGE_ROON_TIME_GATE_PATH
  }

  if (options.roonBrowseGate && isRoonBrowseGatePath(parent.MUSIC_BRIDGE_ROON_BROWSE_GATE_PATH)) {
    environment.MUSIC_BRIDGE_ROON_BROWSE_GATE = '1'
    environment.MUSIC_BRIDGE_ROON_BROWSE_GATE_PATH = parent.MUSIC_BRIDGE_ROON_BROWSE_GATE_PATH
  }

  if (options.roonImageGate && isRoonImageGatePath(parent.MUSIC_BRIDGE_ROON_IMAGE_GATE_PATH)) {
    environment.MUSIC_BRIDGE_ROON_IMAGE_GATE = '1'
    environment.MUSIC_BRIDGE_ROON_IMAGE_GATE_PATH = parent.MUSIC_BRIDGE_ROON_IMAGE_GATE_PATH
  }

  if (options.remoteCoreMode !== 'remote-core-development' && options.localCorePorts) {
    const ports = options.localCorePorts
    for (const [role, value] of [['control', ports.controlPort], ['stream', ports.streamPort]] as const) {
      if (!Number.isInteger(value) || value < 1 || value > 65535) throw new LocalCorePortError('CONFIG_INVALID', role)
      const explicit = parent[role === 'control' ? 'BRIDGE_CONTROL_PORT' : 'BRIDGE_STREAM_PORT']
      const fixedPublicBase = role === 'stream' && Boolean(parent.BRIDGE_PUBLIC_STREAM_BASE_URL?.trim())
      if (explicit?.trim() || fixedPublicBase) {
        const expected = parseLocalCorePort(explicit, role === 'control' ? DEFAULT_LOCAL_CORE_PORTS.controlPort : DEFAULT_LOCAL_CORE_PORTS.streamPort, role)
        if (value !== expected) throw new LocalCorePortError('CONFIG_INVALID', role)
      }
    }
    environment.BRIDGE_CONTROL_PORT = String(ports.controlPort)
    environment.BRIDGE_STREAM_PORT = String(ports.streamPort)
    if (!parent.BRIDGE_PUBLIC_STREAM_BASE_URL?.trim()) {
      const host = parent.BRIDGE_STREAM_HOST?.trim() || '127.0.0.1'
      if (host !== '127.0.0.1' && host !== '::1') throw new LocalCorePortError('CONFIG_INVALID', 'stream')
      environment.BRIDGE_PUBLIC_STREAM_BASE_URL = `http://${host === '::1' ? '[::1]' : host}:${ports.streamPort}`
    }
  }

  if (options.remoteCoreMode === 'remote-core-development') {
    if (options.remoteStreamPort === undefined || !REMOTE_STREAM_PORT_SET.has(options.remoteStreamPort)) {
      throw new Error('Remote Core development mode requires a bounded remote stream port')
    }
    const localPorts = options.remoteLocalPorts ?? resolveRemoteCoreLocalPorts(parent)
    environment.BRIDGE_CONTROL_HOST = '127.0.0.1'
    environment.BRIDGE_CONTROL_PORT = String(localPorts.controlPort)
    environment.BRIDGE_STREAM_HOST = '127.0.0.1'
    environment.BRIDGE_STREAM_PORT = String(localPorts.streamPort)
    environment.BRIDGE_PUBLIC_STREAM_BASE_URL = `http://127.0.0.1:${options.remoteStreamPort}`
    environment.MUSIC_BRIDGE_REMOTE_CORE_MODE = 'remote-core-development'
    environment.MUSIC_BRIDGE_REMOTE_STREAM_PORT = String(options.remoteStreamPort)
    environment.ROON_CORE_HOST = '127.0.0.1'
    environment.ROON_CORE_PORT = '19330'
  }

  return environment
}
