import {
  isCollectionId, isReferenceCatalogKey,
  type CanonicalReference, type CatalogRevisionDetail, type CollectionModel,
} from '@music-bridge/contracts'
import { MobileServiceError } from '../../../../packages/bridge-core/src/mobile/types.js'
import { cassetteAssetUrl } from '../shared/cassette-catalog.js'
import type { CoreSupervisor } from './core-supervisor.js'
import type { createCassetteCatalogService } from './cassette-catalog-service.js'
import type { PhotoDecoderImage } from './collection-photos.js'

const invalid = (): never => { throw new MobileServiceError(400, 'INVALID_REQUEST') }
const missing = (): never => { throw new MobileServiceError(404, 'INVALID_REQUEST') }
const changed = (): never => { throw new MobileServiceError(409, 'SOURCE_CHANGED') }
const fold = (s: string) => s.normalize('NFKC').toUpperCase().replace(/[\s\-.'’]/gu, '')
type Entry = { ref: CanonicalReference; revision: string; matches: CatalogRevisionDetail['matches'] }
const coverID = (r: CanonicalReference) => (r.archive?.primaryAssetId || r.image.kind === 'reference') ? 'cover' : null

function summary({ ref, revision }: Entry) {
  return { bookId: ref.bookId, revision, referenceId: ref.referenceId, brand: ref.brand, model: ref.model,
    series: ref.series, edition: ref.edition, era: ref.era, iec: ref.iec, cover: coverID(ref) }
}

function sameProductName(model: CollectionModel, ref: CanonicalReference, name: string) {
  if ((model.format === 'dat') !== (ref.iec === 'dat')) return false
  if (model.tapeType !== 'unknown' && ref.iec !== 'unknown' && ref.iec !== model.tapeType) return false
  return [{ brand: ref.brand, model: ref.model }, ...(ref.imageAliases ?? [])]
    .some(alias => fold(alias.brand) === fold(model.brand) && fold(alias.model) === fold(name))
}

/** 有些购买表把颜色、首版或分钟数写在型号后面。只把有依据的后缀作为检索提示。 */
function annotatedProductName(model: CollectionModel) {
  const name = model.name.normalize('NFKC').trim()
  const note = /^(.+?)\s*\(\s*(?:首版|初版|black|white|red|purple|blue|green|yellow|pink|silver|gold|[黑白红紫蓝绿黄粉银金]色?)\s*\)$/iu.exec(name)
  if (note) return { name: note[1]!, minutes: null }
  const duration = /^(.*?[a-z])[-\s]*(\d{2,3})\s*(?:min|分钟)?$/iu.exec(name)
  if (duration && model.lengths.includes(Number(duration[2]))) {
    return { name: duration[1]!, minutes: Number(duration[2]) }
  }
  return undefined
}

/** 已确认的关联优先。名称匹配只作型号参考，不能据此在库存里登记版次。 */
export function referencesForPurchasedTape(model: CollectionModel, entries: Entry[], purchaseVersions: readonly string[] = []) {
  const confirmed = entries.filter(e => e.matches.some(m => m.modelId === model.id && m.status === 'confirmed'))
  if (confirmed.length) return { match: 'confirmed', entries: confirmed }
  let candidates = entries.filter(({ ref, matches }) => sameProductName(model, ref, model.name)
    || matches.some(m => m.modelId === model.id && m.status === 'candidate'))
  const exactName = candidates.length > 0
  if (!exactName) {
    const alternate = annotatedProductName(model)
    if (alternate) candidates = entries.filter(({ ref }) => sameProductName(model, ref, alternate.name)
      && (alternate.minutes === null || ref.lengths.includes(alternate.minutes)))
  }
  const editions = candidates.filter(({ ref }) => (model.year !== null || Boolean(model.edition))
    && (model.year === null || [ref.edition, ref.era].includes(String(model.year)))
    && (!model.edition || fold(model.edition) === fold(ref.edition)))
  if (editions.length) return { match: exactName ? 'edition' : 'model', entries: editions }
  const years = purchaseVersions.map(fold)
  const fromSheet = candidates.filter(({ ref }) => [ref.edition, ref.era ?? ''].some(v => v && years.includes(fold(v))))
  if (fromSheet.length) return { match: exactName ? 'edition' : 'model', entries: fromSheet }
  return { match: candidates.length ? 'model' : 'none', entries: candidates }
}

export function createMobileCassetteCatalog(options: {
  request: CoreSupervisor['request']
  archive: () => Pick<ReturnType<typeof createCassetteCatalogService>, 'detail' | 'image'> | undefined
  decode: (bytes: Buffer) => PhotoDecoderImage
}) {
  // 同屏照片共享一次目录读取，不让每张缩略图都重新投影整本图鉴。
  let cache: { dataset: string; until: number; value: Promise<Entry[]> } | undefined
  // 只取实际入库行里的版次文字。表中的采购金额、日期和备注都不发给手机。
  let versionCache: { key: string; value: Promise<Map<string,string[]>> } | undefined
  async function purchaseVersions(dataset: string) {
    const ids: string[] = []
    for (let offset = 0;;) {
      const p = await options.request('spreadsheetImports.history', {offset,limit:25})
      ids.push(...p.items.map(r => r.id))
      offset += p.items.length
      if (offset >= p.total) break
      if (!p.items.length) return changed()
    }
    const key = JSON.stringify([dataset,ids])
    if (versionCache?.key === key) return versionCache.value
    const value = (async () => {
      const models = new Map<string,string[]>(), lots = new Set<string>()
      for (const revisionId of ids) {
        for (let offset = 0;;) {
          const {rows} = await options.request('spreadsheetImports.revision', {revisionId,page:{offset,limit:25}})
          for (const r of rows.items) {
            if (!r.modelId || !r.lotId || !['created','linked'].includes(r.action) || lots.has(r.lotId)) continue
            lots.add(r.lotId)
            const label = r.normalized?.versionCandidate.trim()
            if (!label || label === '未知') continue
            const labels = models.get(r.modelId) ?? []
            if (!labels.includes(label)) labels.push(label)
            models.set(r.modelId,labels)
          }
          offset += rows.items.length
          if (offset >= rows.total) break
          if (!rows.items.length) return changed()
        }
      }
      return models
    })()
    versionCache = {key,value}
    void value.catch(() => { if (versionCache?.value === value) versionCache = undefined })
    return value
  }
  async function readPublished(): Promise<Entry[]> {
    const books = new Set<string>()
    for (let offset = 0;;) {
      const page = await options.request('referenceCatalog.sources', { offset, limit: 25 })
      for (const s of page.items) books.add(s.bookId)
      offset += page.items.length
      if (offset >= page.total) break
      if (!page.items.length || offset >= 1000) throw new MobileServiceError(503, 'CONTENT_LIMIT_EXCEEDED')
    }
    const entries: Entry[] = []
    for (const bookId of books) {
      const h = await options.request('referenceCatalog.history', { bookId, offset: 0, limit: 1 })
      if (!h.currentRevisionId) continue
      const d = await options.request('referenceCatalog.revision', { id: h.currentRevisionId })
      if (d.revision.bookId !== bookId || d.revision.id !== h.currentRevisionId) return changed()
      const matches = new Map(d.currentEntries.map(e => [e.referenceId, e.matches]))
      for (const ref of d.revision.items) entries.push({ ref, revision: d.revision.id, matches: matches.get(ref.referenceId) ?? [] })
    }
    return entries.sort((a,b) => a.ref.brand.localeCompare(b.ref.brand, 'zh-CN') || a.ref.model.localeCompare(b.ref.model, 'zh-CN')
      || a.ref.edition.localeCompare(b.ref.edition, 'zh-CN', {numeric:true}) || a.ref.referenceId.localeCompare(b.ref.referenceId))
  }
  function published(dataset: string) {
    if (cache?.dataset === dataset && cache.until > Date.now()) return cache.value
    const value = readPublished()
    cache = { dataset, until: Date.now() + 5000, value }
    void value.catch(() => { if (cache?.value === value) cache = undefined })
    return value
  }
  async function entry(dataset: string, query: Map<string,string>) {
    const id = query.get('referenceId'), revision = query.get('revision'), book = query.get('bookId')
    if (!isReferenceCatalogKey(id) || !isReferenceCatalogKey(book) || !isCollectionId(revision)) return invalid()
    const rows = await published(dataset)
    const row = rows.find(e => e.ref.bookId === book && e.ref.referenceId === id)
    if (!row) return missing()
    if (row.revision !== revision) return changed()
    return row
  }
  const archive = () => {
    const service = options.archive()
    if (!service) throw new MobileServiceError(503, 'BUSY')
    return service
  }
  async function details(ref: CanonicalReference) {
    return ref.archive ? archive().detail({ sha256: ref.archive.sha256, referenceId: ref.referenceId }) : undefined
  }
  async function owned(query: Map<string,string>) {
    const modelId = query.get('modelId')
    if (!isCollectionId(modelId)) return invalid()
    const d = await options.request('collection.detail', { modelId, page: { offset: 0, limit: 1 } })
    if (!d || d.model.id !== modelId) return missing()
    return d
  }
  const photoBytes = (dataUrl: string) => Buffer.from(dataUrl.slice('data:image/jpeg;base64,'.length), 'base64')
  return {
    purchaseVersions,
    async list(dataset: string, page: {offset: number; limit: number}, search = '', brand = '', iec = '') {
      const entries = await published(dataset)
      const terms = search.trim().split(/\s+/u).filter(Boolean).map(fold)
      const rows = entries.filter(({ ref }) => (!brand || ref.brand === brand) && (!iec || ref.iec === iec)
        && terms.every(t => [ref.brand, ref.model, ref.series, ref.edition, ref.era ?? '', ...(ref.imageAliases ?? []).map(a => a.model)].some(s => fold(s).includes(t))))
      return { datasetId: dataset, ...page, total: rows.length, hasMore: page.offset + page.limit < rows.length,
        brands: [...new Set(entries.map(e => e.ref.brand))], items: rows.slice(page.offset, page.offset + page.limit).map(summary) }
    },
    async detail(dataset: string, query: Map<string,string>) {
      const row = await entry(dataset, query), ref = row.ref, d = await details(ref)
      return { item: summary(row), lengths: [...ref.lengths], yearLabel: d?.bookYearLabel ?? ref.era,
        sections: d?.sections.filter(s => !s.technical).map(s => ({title:s.title, text:s.text}))
          ?? (ref.notes ? [{ title:'资料介绍',text:ref.notes }] : []),
        missingPrimary: d?.missingPrimaryReason ?? null,
        photos: (d?.assets ?? []).filter(a => a.origin !== 'opaque-display' && a.id !== ref.archive?.primaryAssetId
          && a.id !== (ref.archive?.primaryAssetId ?? '') + ':original').map(a => ({ id:a.id, caption:a.caption, origin:a.origin })) }
    },
    async ownedDetail(dataset: string, query: Map<string,string>) {
      const d = await owned(query)
      const [entries, versions] = await Promise.all([published(dataset),purchaseVersions(dataset)])
      const result = referencesForPurchasedTape(d.model, entries, versions.get(d.model.id))
      return { datasetId: dataset, modelId:d.model.id, match: result.match, references:result.entries.map(summary),
        photos: (d.photos ?? []).filter(p => p.modelId === d.model.id).map(p => ({ id:p.id, caption:'我的实物照片', origin:'personal' })) }
    },
    async image(dataset: string, query: Map<string,string>): Promise<Uint8Array> {
      const key = query.get('assetId'), size = query.get('size')
      if (!isReferenceCatalogKey(key) || !['thumb', 'large'].includes(size ?? '')) return invalid()
      let bytes: Buffer
      if (query.has('modelId')) {
        const d = await owned(query)
        if (!d.photos?.some(p => p.modelId === d.model.id && p.id === key)) return missing()
        bytes = photoBytes((await options.request('collection.photo', { photoId:key })).dataUrl)
      } else {
        const {ref} = await entry(dataset, query)
        if (!ref.archive) {
          if (key !== 'cover' || ref.image.kind !== 'reference') return missing()
          bytes = photoBytes(ref.image.image.dataUrl)
        } else {
          let asset = key
          if (key === 'cover') {
            if (!ref.archive.primaryAssetId) return missing()
            asset = ref.archive.primaryAssetId
            if (size === 'large') {
              const original = (await details(ref))?.assets.find(a => a.id === asset + ':original')
              if (original) asset = original.id
            }
          } else if (!(await details(ref))?.assets.some(a => a.id === key && a.origin !== 'opaque-display')) return missing()
          const image = await archive().image(cassetteAssetUrl(ref.archive.sha256, asset), 'GET')
          if (!image.ok) return missing()
          bytes = Buffer.from(await image.arrayBuffer())
        }
      }
      const image = options.decode(bytes)
      const {width,height} = image.getSize()
      if (image.isEmpty() || !width || !height || width * height > 40_000_000) return missing()
      const ratio = Math.min(1,(size === 'thumb' ? 280 : 1400) / Math.max(width,height))
      const result = ratio === 1 ? image : image.resize({width:Math.max(1,Math.round(width*ratio)),height:Math.max(1,Math.round(height*ratio)),quality:'best'})
      const data = result.toJPEG(82)
      if (!data.length || data.length > 2 * 1024 * 1024) throw new MobileServiceError(503, 'CONTENT_LIMIT_EXCEEDED')
      return new Uint8Array(data)
    },
  }
}
