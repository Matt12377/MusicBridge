import type { CanonicalReference, CollectionDescriptor } from '@music-bridge/contracts'

const fold = (value: string): string => value.normalize('NFKC').toUpperCase().replace(/[\s\-.'’/·•・]/gu, '')

const BRAND_ALIAS_MAP: Readonly<Record<string, string>> = {
  '3MSCOTCH': 'SCOTCH',
  '3M': 'SCOTCH',
  SCOTCH: 'SCOTCH',
  FUJIFILM: 'FUJI',
  FUJI: 'FUJI',
  COLUMBIA: 'DENON',
  DENON: 'DENON',
  NATIONAL: 'PANASONIC',
  TECHNICS: 'PANASONIC',
  PANASONIC: 'PANASONIC',
  HITACHI: 'MAXELL',
  LOD: 'MAXELL',
  MAXELL: 'MAXELL',
  VICTOR: 'JVC',
  JVC: 'JVC',
  EMTEC: 'BASF',
  BASF: 'BASF',
  TAIYOYUDEN: 'THATS',
  TRIAD: 'THATS',
  THATS: 'THATS',
  THILIPS: 'PHILIPS',
  PHILIPS: 'PHILIPS',
}

export function canonicalBrandKey(brand: string): string {
  const key = fold(brand)
  return BRAND_ALIAS_MAP[key] ?? key
}

export function stripCassetteModelDecorators(raw: string): string[] {
  const nfkc = raw.normalize('NFKC').trim()
  if (!nfkc) return []
  const variants = new Set<string>()
  const add = (v: string) => {
    const k = fold(v)
    if (k) variants.add(k)
  }
  add(nfkc)
  // 去除末尾括号备注，例如 (RED)、(BLUE)、(purple)、(white)、(首版)、(初版)
  const noParen = nfkc.replace(/\s*[（(][^）)]*[）)]\s*$/u, '').trim()
  if (noParen && noParen !== nfkc) add(noParen)
  // 去除末尾标准磁带时长（仅在前面已有型号字母/数字时剥离，如 HF-PRO46、996 X-II 90、Super Ln-60）
  for (const base of [nfkc, noParen]) {
    if (!base) continue
    const noDur = base.replace(/(?:^|[\s\-]|(?<=[A-Za-z]))(10|15|20|30|40|46|50|54|60|64|70|74|80|90|100|110|120)\s*(?:min|分钟)?$/iu, '').trim()
    if (noDur && noDur.length >= 2) add(noDur)
  }
  // 常见拼写笔误归一化（仅用于图像参考匹配，不改动用户原始库存记录）
  if (/CHRONDIOXOD/iu.test(nfkc)) add('CHROMDIOXID')
  if (/GOLDEN\s*CASSETE/iu.test(nfkc)) add('GOLDEN CASSETTE')
  return [...variants]
}

export function extractEditionYears(raw: string | null | undefined): string[] {
  if (!raw) return []
  const matches = raw.match(/(?:19[6-9]\d|20[0-2]\d)/gu)
  return matches ? [...new Set(matches)] : []
}

function refMatchesBrandAndModel(ref: CanonicalReference, targetBrand: string, targetModelKeys: ReadonlySet<string>): boolean {
  const names = [{ brand: ref.brand, model: ref.model }, ...(ref.imageAliases ?? [])]
  for (const entry of names) {
    if (canonicalBrandKey(entry.brand) !== targetBrand) continue
    for (const candidateKey of stripCassetteModelDecorators(entry.model)) {
      if (targetModelKeys.has(candidateKey)) return true
    }
  }
  return false
}

function refMatchesYearOrEdition(ref: CanonicalReference, model: Pick<CollectionDescriptor, 'edition' | 'year'>): boolean {
  const refYears = new Set<string>([
    ...extractEditionYears(ref.edition),
    ...extractEditionYears(ref.era),
  ])
  if (model.year !== null) {
    const y = String(model.year)
    if (ref.edition === y || ref.era === y || refYears.has(y)) return true
    return false
  }
  const ed = (model.edition || '').trim()
  if (!ed) return true
  if (fold(ref.edition) === fold(ed)) return true
  const modelYears = extractEditionYears(ed)
  if (modelYears.length > 0 && refYears.size > 0) {
    return modelYears.some(y => refYears.has(y))
  }
  // 版次文字属于“待核/图录版”等说明且未提具体年份时，不阻断同型号参考图匹配
  if (/待核|待确认|未知/u.test(ed)) return true
  return false
}

/**
 * 面向展示层的智能参考图匹配：
 * - 始终优先严格同品牌/同型号/同带型/同年代匹配；
 * - 仅在严格匹配无结果时，依次放宽版次年份写法、括号颜色/首版后缀、时长后缀、品牌别名；
 * - 若品牌+型号在图鉴中已明确命中但带型存在录入偏差（如 AXIA A2 / That's PH II），作为兜底仍提供参考图；
 * - 绝不修改用户库存数据，也绝不跨 format（DAT vs Cassette）。
 */
export function smartMatchCassetteReferences<T extends { ref: CanonicalReference }>(
  model: CollectionDescriptor,
  entries: readonly T[],
  options?: { requireImage?: (ref: CanonicalReference) => boolean },
): T[] {
  if (!model.brand.trim() || !model.name.trim()) return []
  const targetBrand = canonicalBrandKey(model.brand)
  const targetModelKeys = new Set(stripCassetteModelDecorators(model.name))
  if (!targetBrand || !targetModelKeys.size) return []

  const isDat = model.format === 'dat'
  const basePool = entries.filter(({ ref }) =>
    (!options?.requireImage || options.requireImage(ref))
    && (isDat ? ref.iec === 'dat' : ref.iec !== 'dat')
    && refMatchesBrandAndModel(ref, targetBrand, targetModelKeys),
  )
  if (!basePool.length) return []

  const iecStrict = basePool.filter(({ ref }) =>
    model.tapeType === 'unknown' || ref.iec === 'unknown' || ref.iec === model.tapeType,
  )
  const pool = iecStrict.length ? iecStrict : basePool

  const editionMatched = pool.filter(({ ref }) => refMatchesYearOrEdition(ref, model))
  const finalList = editionMatched.length ? editionMatched : pool
  return [...finalList].sort((a, b) =>
    a.ref.edition.localeCompare(b.ref.edition) || a.ref.referenceId.localeCompare(b.ref.referenceId),
  )
}
