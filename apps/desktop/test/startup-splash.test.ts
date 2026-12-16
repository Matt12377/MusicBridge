import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import test from 'node:test'

import {
  hasPlayedStartupSplashInSession,
  markStartupSplashPlayedInSession,
  readStartupSplashPreference,
  shouldPlayColdStartSplash,
  STARTUP_SPLASH_FADE_MS,
  STARTUP_SPLASH_HARD_TIMEOUT_MS,
  STARTUP_SPLASH_SESSION_KEY,
  STARTUP_SPLASH_STORAGE_KEY,
  STARTUP_SPLASH_VIDEO_SRC,
  writeStartupSplashPreference,
} from '../src/renderer/src/startup-splash.js'

function createMemoryStorage() {
  const map = new Map<string, string>()
  return {
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null
    },
    setItem(key: string, value: string) {
      map.set(key, value)
    },
  }
}

test('startup splash preference defaults to enabled and persists user toggle cleanly', () => {
  const storage = createMemoryStorage()
  assert.equal(readStartupSplashPreference(storage), true)

  writeStartupSplashPreference(storage, false)
  assert.equal(storage.getItem(STARTUP_SPLASH_STORAGE_KEY), '0')
  assert.equal(readStartupSplashPreference(storage), false)

  writeStartupSplashPreference(storage, true)
  assert.equal(storage.getItem(STARTUP_SPLASH_STORAGE_KEY), '1')
  assert.equal(readStartupSplashPreference(storage), true)
})

test('cold start splash only runs once on first user launch and yields on reduced motion, errors, or reloads', () => {
  const base = {
    coldStartAllowed: true,
    preferenceEnabled: true,
    reducedMotion: false,
    startupFailed: false,
    alreadyPlayedInSession: false,
  }
  assert.equal(shouldPlayColdStartSplash(base), true)
  assert.equal(shouldPlayColdStartSplash({ ...base, coldStartAllowed: false }), false)
  assert.equal(shouldPlayColdStartSplash({ ...base, preferenceEnabled: false }), false)
  assert.equal(shouldPlayColdStartSplash({ ...base, reducedMotion: true }), false)
  assert.equal(shouldPlayColdStartSplash({ ...base, startupFailed: true }), false)
  assert.equal(shouldPlayColdStartSplash({ ...base, alreadyPlayedInSession: true }), false)

  const session = createMemoryStorage()
  assert.equal(hasPlayedStartupSplashInSession(session), false)
  markStartupSplashPlayedInSession(session)
  assert.equal(session.getItem(STARTUP_SPLASH_SESSION_KEY), '1')
  assert.equal(hasPlayedStartupSplashInSession(session), true)
})

test('startup splash bundles the local 5.1s video asset and keeps audio isolated with timeout, skip & cleanup guards', async () => {
  const videoUrl = new URL('../src/renderer/public/media/mousa-orbit-ii-b.mp4', import.meta.url)
  const overlayUrl = new URL('../src/renderer/src/components/StartupSplashOverlay.vue', import.meta.url)
  const iconUrl = new URL('../build/musicbridge-icon.icns', import.meta.url)

  const [videoBytes, videoStat, iconStat, overlaySource] = await Promise.all([
    readFile(videoUrl),
    stat(videoUrl),
    stat(iconUrl),
    readFile(overlayUrl, 'utf8'),
  ])

  assert.equal(STARTUP_SPLASH_VIDEO_SRC, './media/mousa-orbit-ii-b.mp4')
  assert.equal(videoStat.size, 15_691_030)
  assert.equal(
    createHash('sha256').update(videoBytes).digest('hex'),
    'c8133b82499b1e1b46a28cfd3a119f0390f83d3d88521e08f842009c851355b5',
  )
  assert.ok(
    STARTUP_SPLASH_HARD_TIMEOUT_MS >= 5_900 && STARTUP_SPLASH_HARD_TIMEOUT_MS <= 7_000,
    `hard timeout (${STARTUP_SPLASH_HARD_TIMEOUT_MS}ms) should cover 5.1s video plus startup margin while staying bounded`,
  )
  assert.equal(STARTUP_SPLASH_FADE_MS, 420)
  assert.ok(iconStat.size > 100_000, 'firebird icns should contain multi-resolution iconset')
  assert.match(overlaySource, /muted/)
  assert.match(overlaySource, /event\.key === 'Escape'/)
  assert.match(overlaySource, /video\.removeAttribute\('src'\)/)
  assert.match(overlaySource, /video\.load\(\)/)
  assert.match(overlaySource, /if \(failed\) dismiss\(true\)/)
})
