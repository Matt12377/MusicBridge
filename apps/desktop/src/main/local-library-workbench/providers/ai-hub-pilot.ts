import type { LocalNameBackend, LocalNameConfiguration, LocalNameTransportOptions } from './name-transport.js'

export interface MousaAiHubPilotEnv {
  MOUSA_AI_HUB_ENABLED?: string
  MOUSA_AI_HUB_URL?: string
  MOUSA_AI_HUB_APP_KEY?: string
  MOUSA_AI_HUB_CAPABILITY?: string
  MOUSA_AI_HUB_PRIORITY?: string
}

const VALID_PRIORITIES = new Set(['realtime', 'interactive', 'batch'])

function isAllowedAiHubBaseUrl(rawUrl: string): boolean {
  if (!rawUrl || rawUrl.length > 2048 || /[\u0000-\u0020\u007f\\]/u.test(rawUrl)) return false
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return false
  if (parsed.protocol === 'https:') return true
  if (parsed.protocol !== 'http:') return false
  const host = parsed.hostname.trim().toLowerCase()
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
}

/**
 * P3 试点适配层：严格按需开启（默认 OFF），一键置空或设为 0 即可完全回退 Mousa 原路径。
 * - 凭据仅在 Main 进程内解析，绝不进入 Renderer、Core、日志或磁盘明文；
 * - 仅在 `MOUSA_AI_HUB_ENABLED=1` 且 `backend === 'vllm'` 时路由至 AI Hub 共享协议契约 v1；
 * - 强制 `MOUSA_AI_HUB_URL` 仅允许 loopback `http://` 或 `https://`，禁止向非回环明文发送 Bearer 密钥；
 * - 强制 `X-Hub-Privacy: local_only`，且保留原 `ollama` / `vllm` / `cloud` 路径零改动。
 */
export function resolveMousaAiHubPilotConfig(
  env: MousaAiHubPilotEnv = process.env,
): { enabled: true; baseUrl: string; capability: string; apiKey: string; priority: 'realtime' | 'interactive' | 'batch' } | { enabled: false } {
  const flag = (env.MOUSA_AI_HUB_ENABLED ?? '').trim().toLowerCase()
  if (flag !== '1' && flag !== 'true') return { enabled: false }
  const baseUrl = (env.MOUSA_AI_HUB_URL ?? '').trim()
  const apiKey = (env.MOUSA_AI_HUB_APP_KEY ?? '').trim()
  const capability = (env.MOUSA_AI_HUB_CAPABILITY ?? 'cap:mousa.name_suggest').trim()
  const rawPriority = (env.MOUSA_AI_HUB_PRIORITY ?? 'interactive').trim().toLowerCase()
  const priority = (VALID_PRIORITIES.has(rawPriority) ? rawPriority : 'interactive') as 'realtime' | 'interactive' | 'batch'
  if (!baseUrl || !apiKey || !capability || !isAllowedAiHubBaseUrl(baseUrl)) return { enabled: false }
  return { enabled: true, baseUrl, capability, apiKey, priority }
}

export function wrapNameSettingsWithAiHubPilot(
  base: Pick<LocalNameTransportOptions, 'getConfiguration' | 'resolveSecret'>,
  envProvider: () => MousaAiHubPilotEnv = () => process.env,
): Pick<LocalNameTransportOptions, 'getConfiguration' | 'resolveSecret'> {
  return {
    async getConfiguration(backend: LocalNameBackend): Promise<LocalNameConfiguration | null> {
      const pilot = resolveMousaAiHubPilotConfig(envProvider())
      if (pilot.enabled && backend === 'vllm') {
        return {
          baseUrl: pilot.baseUrl,
          model: pilot.capability,
          requiresSecret: true,
          aiHub: {
            priority: pilot.priority,
            privacy: 'local_only',
          },
        }
      }
      return base.getConfiguration(backend)
    },
    async resolveSecret(backend: LocalNameBackend, configuration: LocalNameConfiguration, signal: AbortSignal): Promise<string | null> {
      const pilot = resolveMousaAiHubPilotConfig(envProvider())
      if (pilot.enabled && backend === 'vllm' && configuration.baseUrl === pilot.baseUrl && configuration.model === pilot.capability) {
        return signal.aborted ? null : pilot.apiKey
      }
      return base.resolveSecret ? base.resolveSecret(backend, configuration, signal) : null
    },
  }
}
