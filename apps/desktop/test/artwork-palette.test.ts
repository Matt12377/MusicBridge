import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildPaletteFromRgba,
  DEFAULT_FLUID_PALETTE,
  extractArtworkPalette,
} from '../src/renderer/src/composables/artworkPalette.js'

function makePixels(colors: Array<[number, number, number, number]>): Uint8ClampedArray {
  const arr = new Uint8ClampedArray(colors.length * 4)
  colors.forEach(([r, g, b, a], idx) => {
    arr[idx * 4] = r
    arr[idx * 4 + 1] = g
    arr[idx * 4 + 2] = b
    arr[idx * 4 + 3] = a
  })
  return arr
}

test('buildPaletteFromRgba 从多色封面像素提炼 4 组独立流体色并区分明暗封面', () => {
  const vividDark = makePixels([
    ...Array.from({ length: 40 }, () => [18, 62, 112, 255] as [number, number, number, number]),
    ...Array.from({ length: 30 }, () => [198, 92, 46, 255] as [number, number, number, number]),
    ...Array.from({ length: 20 }, () => [88, 36, 128, 255] as [number, number, number, number]),
    ...Array.from({ length: 10 }, () => [20, 120, 96, 255] as [number, number, number, number]),
  ])
  const darkPalette = buildPaletteFromRgba(vividDark)
  assert.equal(darkPalette.isLightCover, false)
  assert.equal(darkPalette.orbs.length, 4)
  for (const hex of [darkPalette.base, ...darkPalette.orbs]) {
    assert.match(hex, /^#[0-9a-f]{6}$/u)
  }
  assert.match(darkPalette.accentRgb, /^\d{1,3}, \d{1,3}, \d{1,3}$/u)
  assert.ok(new Set(darkPalette.orbs).size >= 3)

  const brightCover = makePixels(
    Array.from({ length: 64 }, () => [235, 226, 214, 255] as [number, number, number, number]),
  )
  const lightPalette = buildPaletteFromRgba(brightCover)
  assert.equal(lightPalette.isLightCover, true)
  assert.equal(lightPalette.orbs.length, 4)
})

test('buildPaletteFromRgba 全透明像素安全回退默认流体色，extractArtworkPalette 无 DOM 安全回退', async () => {
  const transparent = makePixels([[0, 0, 0, 0], [255, 255, 255, 0]])
  assert.deepEqual(buildPaletteFromRgba(transparent), DEFAULT_FLUID_PALETTE)
  assert.deepEqual(await extractArtworkPalette(''), DEFAULT_FLUID_PALETTE)
  assert.deepEqual(await extractArtworkPalette('data:image/png;base64,AAAA'), DEFAULT_FLUID_PALETTE)
})
