export interface ArtworkFluidPalette {
  base: string
  orbs: readonly [string, string, string, string]
  accentRgb: string
  isLightCover: boolean
}

export const DEFAULT_FLUID_PALETTE: ArtworkFluidPalette = {
  base: '#12131a',
  orbs: ['#3b4266', '#283652', '#523859', '#1e283b'],
  accentRgb: '120, 130, 165',
  isLightCover: false,
}

const PALETTE_CACHE_MAX = 120
const paletteCache = new Map<string, ArtworkFluidPalette>()

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255
  const gn = g / 255
  const bn = b / 255
  const max = Math.max(rn, gn, bn)
  const min = Math.min(rn, gn, bn)
  const l = (max + min) / 2
  if (max === min) return [0, 0, l]
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  let h = 0
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0)
  else if (max === gn) h = (bn - rn) / d + 2
  else h = (rn - gn) / d + 4
  return [h / 6, s, l]
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const hue = ((h % 1) + 1) % 1
  if (s <= 0.0001) {
    const v = Math.round(clamp(l, 0, 1) * 255)
    return [v, v, v]
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s
  const p = 2 * l - q
  const channel = (t: number): number => {
    let x = t
    if (x < 0) x += 1
    if (x > 1) x -= 1
    if (x < 1 / 6) return p + (q - p) * 6 * x
    if (x < 1 / 2) return q
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6
    return p
  }
  return [
    Math.round(clamp(channel(hue + 1 / 3), 0, 1) * 255),
    Math.round(clamp(channel(hue), 0, 1) * 255),
    Math.round(clamp(channel(hue - 1 / 3), 0, 1) * 255),
  ]
}

function rgbToHex(r: number, g: number, b: number): string {
  const part = (n: number) => clamp(Math.round(n), 0, 255).toString(16).padStart(2, '0')
  return `#${part(r)}${part(g)}${part(b)}`
}

interface Bucket {
  rSum: number
  gSum: number
  bSum: number
  weight: number
  count: number
}

/** 从采样像素提炼 4 组层次分明、高对比安全且富有氛围感的封面流体色。 */
export function buildPaletteFromRgba(pixels: Uint8ClampedArray): ArtworkFluidPalette {
  const buckets = new Map<number, Bucket>()
  let totalR = 0
  let totalG = 0
  let totalB = 0
  let totalCount = 0

  for (let i = 0; i + 3 < pixels.length; i += 4) {
    const alpha = pixels[i + 3]!
    if (alpha < 140) continue
    const r = pixels[i]!
    const g = pixels[i + 1]!
    const b = pixels[i + 2]!
    totalR += r
    totalG += g
    totalB += b
    totalCount += 1

    const [, s, l] = rgbToHsl(r, g, b)
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4)
    const chromaBoost = 1 + s * 2.4
    const midtoneBoost = 1 - Math.abs(l - 0.48) * 1.1
    const weight = Math.max(0.18, chromaBoost * Math.max(0.25, midtoneBoost))
    const existing = buckets.get(key)
    if (existing) {
      existing.rSum += r
      existing.gSum += g
      existing.bSum += b
      existing.weight += weight
      existing.count += 1
    } else {
      buckets.set(key, { rSum: r, gSum: g, bSum: b, weight, count: 1 })
    }
  }

  if (totalCount === 0 || buckets.size === 0) return DEFAULT_FLUID_PALETTE

  const avgR = totalR / totalCount
  const avgG = totalG / totalCount
  const avgB = totalB / totalCount
  const avgLuminance = (0.2126 * avgR + 0.7152 * avgG + 0.0722 * avgB) / 255
  const isLightCover = avgLuminance >= 0.58

  const ranked = [...buckets.values()]
    .map(bucket => {
      const r = bucket.rSum / bucket.count
      const g = bucket.gSum / bucket.count
      const b = bucket.bSum / bucket.count
      const [h, s, l] = rgbToHsl(r, g, b)
      return { r, g, b, h, s, l, score: bucket.weight }
    })
    .sort((a, b) => b.score - a.score)

  const picked: typeof ranked = []
  for (const candidate of ranked) {
    if (picked.length >= 4) break
    const tooClose = picked.some(prev => {
      const dr = prev.r - candidate.r
      const dg = prev.g - candidate.g
      const db = prev.b - candidate.b
      return dr * dr + dg * dg + db * db < 1_900
    })
    if (!tooClose) picked.push(candidate)
  }

  const primary = picked[0] ?? ranked[0]!
  while (picked.length < 4) {
    const idx = picked.length
    const hueShift = idx === 1 ? 0.07 : idx === 2 ? -0.06 : 0.14
    const sat = clamp(primary.s * (idx === 3 ? 0.75 : 1.05), 0.12, 0.72)
    const lum = clamp(primary.l + (idx === 1 ? 0.08 : idx === 2 ? -0.10 : 0.04), 0.22, 0.56)
    const [r, g, b] = hslToRgb(primary.h + hueShift, sat, lum)
    picked.push({ r, g, b, h: (primary.h + hueShift + 1) % 1, s: sat, l: lum, score: 0 })
  }

  // 控制全屏流体背景亮度区间，保证纯白歌词与播控永远清晰易读同时保留封面情绪色。
  const tuneOrb = (entry: (typeof picked)[number], index: number): string => {
    const boostedSat = entry.s < 0.08
      ? entry.s * 0.9
      : clamp(entry.s * 1.28, 0.26, 0.80)
    const targetLum = index === 0
      ? clamp(entry.l, 0.26, 0.46)
      : index === 1
        ? clamp(entry.l + 0.05, 0.30, 0.52)
        : index === 2
          ? clamp(entry.l - 0.04, 0.22, 0.44)
          : clamp(entry.l - 0.08, 0.18, 0.36)
    const [r, g, b] = hslToRgb(entry.h, boostedSat, targetLum)
    return rgbToHex(r, g, b)
  }

  const baseSat = clamp(primary.s * 0.62, 0.04, 0.42)
  const [br, bg, bb] = hslToRgb(primary.h, baseSat, 0.11)
  const [ar, ag, ab] = hslToRgb(primary.h, clamp(primary.s * 1.1, 0.12, 0.72), clamp(primary.l, 0.34, 0.58))

  return {
    base: rgbToHex(br, bg, bb),
    orbs: [
      tuneOrb(picked[0]!, 0),
      tuneOrb(picked[1]!, 1),
      tuneOrb(picked[2]!, 2),
      tuneOrb(picked[3]!, 3),
    ],
    accentRgb: `${ar}, ${ag}, ${ab}`,
    isLightCover,
  }
}

function rememberPalette(key: string, palette: ArtworkFluidPalette): ArtworkFluidPalette {
  if (paletteCache.has(key)) paletteCache.delete(key)
  paletteCache.set(key, palette)
  if (paletteCache.size > PALETTE_CACHE_MAX) {
    const oldest = paletteCache.keys().next().value
    if (oldest !== undefined) paletteCache.delete(oldest)
  }
  return palette
}

export async function extractArtworkPalette(src: string | undefined | null): Promise<ArtworkFluidPalette> {
  if (!src || typeof document === 'undefined' || typeof Image === 'undefined') {
    return DEFAULT_FLUID_PALETTE
  }
  const cached = paletteCache.get(src)
  if (cached) return cached

  return new Promise(resolve => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.decoding = 'async'
    const finish = (palette: ArtworkFluidPalette) => resolve(rememberPalette(src, palette))
    img.onload = () => {
      try {
        const size = 24
        const canvas = document.createElement('canvas')
        canvas.width = size
        canvas.height = size
        const ctx = canvas.getContext('2d', { willReadFrequently: true })
        if (!ctx) { finish(DEFAULT_FLUID_PALETTE); return }
        ctx.drawImage(img, 0, 0, size, size)
        const data = ctx.getImageData(0, 0, size, size).data
        finish(buildPaletteFromRgba(data))
      } catch {
        finish(DEFAULT_FLUID_PALETTE)
      }
    }
    img.onerror = () => finish(DEFAULT_FLUID_PALETTE)
    img.src = src
  })
}
