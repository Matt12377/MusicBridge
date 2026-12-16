import type { InjectionKey, Ref } from 'vue'

export const STARTUP_SPLASH_STORAGE_KEY = 'musicbridge.startupSplashEnabled'
export const STARTUP_SPLASH_SESSION_KEY = 'musicbridge.startupSplashPlayed'
export const STARTUP_SPLASH_VIDEO_SRC = './media/mousa-orbit-ii-b.mp4'
export const STARTUP_SPLASH_HARD_TIMEOUT_MS = 5900
export const STARTUP_SPLASH_FADE_MS = 420

export interface StartupSplashController {
  readonly enabled: Readonly<Ref<boolean>>
  setEnabled(value: boolean): void
  preview(): void
}

export const startupSplashKey: InjectionKey<StartupSplashController> = Symbol('startupSplash')

export function readStartupSplashPreference(storage?: Pick<Storage, 'getItem'> | null): boolean {
  try {
    const raw = storage?.getItem(STARTUP_SPLASH_STORAGE_KEY)
    if (raw === '0' || raw === 'false') return false
    return true
  } catch {
    return true
  }
}

export function writeStartupSplashPreference(storage: Pick<Storage, 'setItem'> | null | undefined, enabled: boolean): void {
  try {
    storage?.setItem(STARTUP_SPLASH_STORAGE_KEY, enabled ? '1' : '0')
  } catch {
    /* 本地存储不可写时仍允许本次会话生效。 */
  }
}

export function hasPlayedStartupSplashInSession(storage?: Pick<Storage, 'getItem'> | null): boolean {
  try {
    return storage?.getItem(STARTUP_SPLASH_SESSION_KEY) === '1'
  } catch {
    return false
  }
}

export function markStartupSplashPlayedInSession(storage?: Pick<Storage, 'setItem'> | null): void {
  try {
    storage?.setItem(STARTUP_SPLASH_SESSION_KEY, '1')
  } catch {
    /* 忽略不可写会话存储。 */
  }
}

export function shouldPlayColdStartSplash(options: {
  coldStartAllowed: boolean
  preferenceEnabled: boolean
  reducedMotion: boolean
  startupFailed: boolean
  alreadyPlayedInSession: boolean
}): boolean {
  if (!options.coldStartAllowed) return false
  if (!options.preferenceEnabled) return false
  if (options.reducedMotion) return false
  if (options.startupFailed) return false
  if (options.alreadyPlayedInSession) return false
  return true
}
