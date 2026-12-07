import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readdir } from 'node:fs/promises'
import path from 'node:path'
import { isCollectionId, isReferenceCatalogKey, type CatalogHistory, type CatalogRevisionPreview } from '@music-bridge/contracts'
import {
  prepareCassetteArchive, loadCassetteArchive, getCassetteArchiveRecord, getCassetteArchiveAsset,
  type LoadedCassetteArchive,
} from '../../../../packages/bridge-core/src/collection/cassette-archive.js'
import {
  cassetteAssetUrl, cassettePageUrl,
  type CassetteArchivePreview, type CassetteBookBrandChapter, type CassetteBookEssay,
  type CassetteBookMonograph, type CassetteBookPageImage, type CassetteBookRefMeta,
  type CassetteBuiltinCatalog, type CassetteReferenceDetail, type CassettePreviewProgress, type CassettePreviewControl,
} from '../shared/cassette-catalog.js'
import { createBuiltinCassetteEncyclopedia, type BuiltinCassetteEncyclopedia } from './builtin-cassette-encyclopedia.js'
import type { CoreSupervisor } from './core-supervisor.js'

type JsonRecord = Record<string, unknown>
const record = (value: unknown): JsonRecord => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : {}
const string = (value: unknown): string => typeof value === 'string' ? value : ''
const text = (value: unknown): string => typeof value === 'string' ? value : value === undefined || value === null ? '' : JSON.stringify(value, null, 2)
const hash = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value)
const safePageId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(value)
const fail = (): never => { throw new Error('磁带资料暂时不可读取，已有目录和库存保留。') }

function isWithinDirectory(rootDir: string, candidate: string): boolean {
  const rel = path.relative(rootDir, candidate)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

async function readRegularFileLimited(filePath: string, maxBytes: number): Promise<Buffer | null> {
  try {
    const before = await lstat(filePath, { bigint: true })
    if (!before.isFile() || before.isSymbolicLink() || before.size < 1n || before.size > BigInt(maxBytes)) return null
    const fd = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const stat = await fd.stat({ bigint: true })
      if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || stat.size > BigInt(maxBytes)) return null
      return await fd.readFile()
    } finally {
      await fd.close()
    }
  } catch {
    return null
  }
}

async function resolveArchiveContentRoot(archiveDirectory: string, expectedSha256?: string): Promise<{ contentRoot: string; title: string; sourceVersion: string } | null> {
  const manifestBytes = await readRegularFileLimited(path.join(archiveDirectory, 'manifest.json'), 8 * 1024 * 1024)
  if (!manifestBytes) return null
  try {
    const manifest = record(JSON.parse(manifestBytes.toString('utf8')))
    if (manifest.schema !== 1) return null
    if (expectedSha256 && manifest.sha256 !== expectedSha256) return null
    const rootRel = string(manifest.root).replace(/\/+$/u, '')
    if (!rootRel || path.isAbsolute(rootRel) || rootRel.includes('\\') || rootRel.split('/').some(p => !p || p === '.' || p === '..')) return null
    const filesRoot = path.resolve(archiveDirectory, 'files')
    const contentRoot = path.resolve(filesRoot, rootRel)
    if (!isWithinDirectory(filesRoot, contentRoot)) return null
    const info = await lstat(contentRoot)
    if (!info.isDirectory() || info.isSymbolicLink()) return null
    const summary = record(manifest.summary)
    return {
      contentRoot,
      title: string(summary.title) || '磁带·随身听 完全收藏手册',
      sourceVersion: string(summary.sourceVersion),
    }
  } catch {
    return null
  }
}

async function listAvailablePageFiles(contentRoot: string): Promise<Map<string, { fileName: string; contentType: string }>> {
  const result = new Map<string, { fileName: string; contentType: string }>()
  const pagesDir = path.join(contentRoot, 'source', 'pages')
  try {
    const dirStat = await lstat(pagesDir)
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return result
    const entries = await readdir(pagesDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink()) continue
      const ext = path.extname(entry.name).toLowerCase()
      const contentType = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ''
      if (!contentType) continue
      const pageId = entry.name.slice(0, -ext.length)
      if (!safePageId(pageId)) continue
      result.set(pageId, { fileName: entry.name, contentType })
    }
  } catch {
    // 合成测试档案可能不含整页扫描，静默返回空表。
  }
  return result
}

function brandKeysFromPageId(pageId: string): string[] {
  const lower = pageId.toLowerCase()
  if (lower.startsWith('tdk_')) return ['TDK']
  if (lower.startsWith('sony_')) return ['SONY']
  if (lower.startsWith('maxell_')) return ['maxell']
  if (lower.startsWith('fuji_axia_')) return ['FUJI', 'AXIA']
  if (lower.startsWith('denon_')) return ['DENON']
  if (lower.startsWith('other_')) return ['OTHER']
  return []
}

function brandDisplayName(brandKey: string): string {
  switch (brandKey) {
    case 'TDK': return 'TDK'
    case 'SONY': return 'SONY'
    case 'maxell': return 'maxell'
    case 'FUJI':
    case 'AXIA': return 'FUJI · AXIA'
    case 'DENON': return 'COLUMBIA · DENON'
    case 'OTHER': return '其他音频与家电品牌'
    default: return brandKey
  }
}

function extractSummarySentence(body: string, maxLen = 132): string {
  const clean = body.replace(/\r/gu, '').split('\n').map(l => l.trim()).filter(Boolean)
    .filter(l => !/^(?:TDK|SONY|maxell|FUJI\s*\|\s*AXIA|DENON|COLUMBIA|TDK\s*品牌介绍|Metal Vertex 专题正文)$/iu.test(l))
    .join(' ')
  if (!clean) return ''
  if (clean.length <= maxLen) return clean
  const sentenceEnd = clean.slice(0, maxLen + 20).search(/[。！？]/u)
  if (sentenceEnd >= 36 && sentenceEnd <= maxLen + 12) return clean.slice(0, sentenceEnd + 1)
  return `${clean.slice(0, maxLen).trim()}…`
}

function extractFourDigitYear(raw: string): string | null {
  const match = /\b(19[6-9]\d|20[0-2]\d)\b/u.exec(raw)
  return match ? match[1]! : null
}

function featureMetaForBrand(brandKey: string, fallbackTitle: string): { title: string; subtitle: string; featuredBrand?: string; featuredModelQuery?: string } {
  switch (brandKey) {
    case 'TDK':
      return { title: '1979 TDK METAL MA-R', subtitle: '日本国产第一款全透明金属压铸框架磁带', featuredBrand: 'TDK', featuredModelQuery: 'MA-R' }
    case 'SONY':
      return { title: 'SONY SUPER METAL MASTER', subtitle: '索尼高性能录音带的巅峰收官之作', featuredBrand: 'SONY', featuredModelQuery: 'Super Metal Master' }
    case 'maxell':
      return { title: '1989 maxell Metal Vertex', subtitle: '姗姗来迟的序列号典藏级金属旗舰', featuredBrand: 'maxell', featuredModelQuery: 'Metal Vertex' }
    default:
      return { title: fallbackTitle || `${brandKey} 专题阅读`, subtitle: '原书旗舰专题' }
  }
}

/** 只读构建原书专著索引：品牌传记、进化史、旗舰专题、原书页码映射与年代总表。绝不修改 SQLite 或档案文件。 */
export async function buildCassetteBookMonograph(archiveDir: string, sha256: string): Promise<CassetteBookMonograph | null> {
  const resolved = await resolveArchiveContentRoot(archiveDir, sha256)
  if (!resolved) return null
  const { contentRoot, title: archiveTitle, sourceVersion } = resolved
  const panelsBytes = await readRegularFileLimited(path.join(contentRoot, 'catalog', 'source_text_panels.json'), 32 * 1024 * 1024)
  if (!panelsBytes) return null
  let rawDoc: JsonRecord
  try {
    rawDoc = record(JSON.parse(panelsBytes.toString('utf8')))
  } catch {
    return null
  }
  const pageFiles = await listAvailablePageFiles(contentRoot)
  const makePageImage = (pageId: string, printedPage: string, role: string): CassetteBookPageImage | null => {
    if (!safePageId(pageId) || !pageFiles.has(pageId)) return null
    return { pageId, printedPage, role, url: cassettePageUrl(sha256, pageId) }
  }

  const pages = Array.isArray(rawDoc.pages) ? rawDoc.pages.map(record) : []
  let bookTitle = '磁带·随身听 完全收藏手册'
  let bookSubtitle = 'CASSETTE TAPE COMPLETE BOOK'
  let coverPage: CassetteBookPageImage | null = null
  let contentsPage: CassetteBookPageImage | null = null
  let preface: CassetteBookEssay | null = null
  const historyPagesRaw: Array<{ pageId: string; printedPage: string; text: string; img: CassetteBookPageImage | null }> = []
  const brandIntroRaw = new Map<string, { pageId: string; printedPage: string; text: string; img: CassetteBookPageImage | null }>()
  const brandChronology = new Map<string, CassetteBookPageImage[]>()
  const featureByBrand = new Map<string, Array<{ pageId: string; printedPage: string; text: string; img: CassetteBookPageImage | null }>>()

  for (const page of pages) {
    const pageId = string(page.source_page_id)
    const printedPage = string(page.printed_page)
    const role = string(page.role)
    const pageText = string(page.page_text_zh).trim()
    const img = makePageImage(pageId, printedPage, role)

    if (role === 'book_cover') {
      coverPage = img
      if (pageText.includes('完全收藏手册')) bookTitle = '磁带·随身听 完全收藏手册'
      const subMatch = /CASSETTE TAPE[^\n]*/iu.exec(pageText)
      if (subMatch) bookSubtitle = subMatch[0].trim()
      continue
    }
    if (role === 'contents') {
      contentsPage = img
      continue
    }
    if (role === 'preface_and_source_scope') {
      preface = {
        id: 'preface',
        title: 'PART.1 磁带篇 · 序言',
        subtitle: '从 1962 飞利浦标准到日本 Hi-Fi 黄金时代',
        printedPages: printedPage ? `p.${printedPage}` : 'p.001',
        body: pageText,
        pages: img ? [img] : [],
      }
      continue
    }
    if (role === 'history_caption') {
      historyPagesRaw.push({ pageId, printedPage, text: pageText, img })
      continue
    }
    const keys = brandKeysFromPageId(pageId)
    if (!keys.length) continue
    if (role === 'brand_introduction' || role === 'brand_history' || role === 'chapter_title') {
      for (const key of keys) {
        if (!brandIntroRaw.has(key)) brandIntroRaw.set(key, { pageId, printedPage, text: pageText, img })
      }
      continue
    }
    if (role === 'chronological_table' || role === 'chronology_appendix' || role === 'chronology') {
      if (img) {
        for (const key of keys) {
          const list = brandChronology.get(key) ?? []
          list.push(img)
          brandChronology.set(key, list)
        }
      }
      continue
    }
    if (role === 'editorial_feature' || role === 'feature' || role === 'product_feature_article') {
      const primaryBrand = keys[0]!
      const list = featureByBrand.get(primaryBrand) ?? []
      list.push({ pageId, printedPage, text: pageText, img })
      featureByBrand.set(primaryBrand, list)
    }
  }

  const historyEssays: CassetteBookEssay[] = []
  if (historyPagesRaw.length) {
    const pageNums = historyPagesRaw.map(p => p.printedPage).filter(Boolean)
    const printedPages = pageNums.length > 1 ? `p.${pageNums[0]}–${pageNums[pageNums.length - 1]}` : pageNums[0] ? `p.${pageNums[0]}` : 'p.002–003'
    historyEssays.push({
      id: 'compact-cassette-evolution',
      title: '紧凑型盒式录音磁带进化史',
      subtitle: '1962 飞利浦发布标准 · 1966 免费公开 · 1970s–1990s 日本高性能化浪潮',
      printedPages,
      body: historyPagesRaw.map(p => p.text).filter(Boolean).join('\n\n'),
      pages: historyPagesRaw.map(p => p.img).filter((p): p is CassetteBookPageImage => p !== null),
    })
  }

  const featureArticles: CassetteBookEssay[] = []
  const featureArticleByBrand = new Map<string, CassetteBookEssay>()
  const featureOrder = ['TDK', 'SONY', 'maxell', ...[...featureByBrand.keys()].filter(k => !['TDK', 'SONY', 'maxell'].includes(k))]
  for (const brandKey of featureOrder) {
    const entries = featureByBrand.get(brandKey)
    if (!entries?.length) continue
    const pageNums = entries.map(e => e.printedPage).filter(Boolean)
    const printedPages = pageNums.length > 1 ? `p.${pageNums[0]}–${pageNums[pageNums.length - 1]}` : pageNums[0] ? `p.${pageNums[0]}` : ''
    const firstLine = entries[0]!.text.split('\n').map(s => s.trim()).find(Boolean) ?? ''
    const meta = featureMetaForBrand(brandKey, firstLine)
    const article: CassetteBookEssay = {
      id: `feature-${brandKey.toLowerCase()}`,
      title: meta.title,
      subtitle: meta.subtitle,
      printedPages,
      body: entries.map(e => e.text).filter(Boolean).join('\n\n'),
      pages: entries.map(e => e.img).filter((p): p is CassetteBookPageImage => p !== null),
      ...(meta.featuredBrand ? { featuredBrand: meta.featuredBrand } : {}),
      ...(meta.featuredModelQuery ? { featuredModelQuery: meta.featuredModelQuery } : {}),
    }
    featureArticles.push(article)
    featureArticleByBrand.set(brandKey, article)
  }

  const brandChapters: Record<string, CassetteBookBrandChapter> = {}
  const allBrandKeys = new Set<string>([...brandIntroRaw.keys(), ...brandChronology.keys(), ...featureArticleByBrand.keys()])
  for (const brandKey of allBrandKeys) {
    const intro = brandIntroRaw.get(brandKey)
    const body = intro?.text ?? ''
    brandChapters[brandKey] = {
      brandKey,
      displayName: brandDisplayName(brandKey),
      printedPage: intro?.printedPage ? `p.${intro.printedPage}` : '',
      summary: extractSummarySentence(body),
      body,
      introPage: intro?.img ?? null,
      chronologyPages: brandChronology.get(brandKey) ?? [],
      featureArticle: featureArticleByBrand.get(brandKey) ?? null,
    }
  }

  const refMeta: Record<string, CassetteBookRefMeta> = {}
  const panels = Array.isArray(rawDoc.panels) ? rawDoc.panels.map(record) : []
  for (const panel of panels) {
    const refIds = Array.isArray(panel.canonical_reference_ids)
      ? panel.canonical_reference_ids.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : []
    if (!refIds.length) continue
    const summary = string(panel.summary_zh).trim() || null
    const printedPage = string(panel.printed_page).trim() || null
    const sourcePageId = safePageId(panel.source_page_id) ? panel.source_page_id : null
    const pageUrl = sourcePageId && pageFiles.has(sourcePageId) ? cassettePageUrl(sha256, sourcePageId) : null
    const bookYear = extractFourDigitYear(string(panel.heading_raw)) ?? extractFourDigitYear(string(panel.transcription_zh).slice(0, 48))
    for (const refId of refIds) {
      const existing = refMeta[refId]
      if (!existing) {
        refMeta[refId] = { summary, printedPage, sourcePageId, pageUrl, bookYear }
      } else {
        if (!existing.summary && summary) existing.summary = summary
        if (!existing.printedPage && printedPage) existing.printedPage = printedPage
        if (!existing.sourcePageId && sourcePageId) {
          existing.sourcePageId = sourcePageId
          existing.pageUrl = pageUrl
        }
        if (!existing.bookYear && bookYear) existing.bookYear = bookYear
      }
    }
  }

  return {
    sha256,
    bookTitle: bookTitle || archiveTitle,
    bookSubtitle,
    sourceVersion,
    coverPage,
    contentsPage,
    preface,
    historyEssays,
    featureArticles,
    brandChapters,
    refMeta,
  }
}

/** 原书文本只作安全文字投影；完整原记录和档案始终保存于应用管理目录。 */
export async function projectCassetteReference(archive: LoadedCassetteArchive, referenceId: string): Promise<CassetteReferenceDetail> {
  const source = await getCassetteArchiveRecord(archive, referenceId), info = record(source.r3_information)
  const linked = archive.index.references[referenceId]
  if (!linked) return fail()
  const sections: Array<CassetteReferenceDetail['sections'][number]> = []
  const add = (title: string, value: unknown, technical = false) => {
    const content = text(value)
    if (content) sections.push({ title, text: content, ...(technical ? { technical: true as const } : {}) })
  }
  const prose = (raw: unknown): string => (Array.isArray(raw) ? raw : [raw])
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0).join('\n')
  const labels: Record<string, string> = { materials: '磁性材料', construction: '带壳与结构', features: '特性', intended_use: '用途', edition_changes: '版次变化', other_specs: '其他规格' }
  add('资料摘要', info.summary_zh)
  const candidatePages = new Map<string, string>()
  if (Array.isArray(info.source_transcriptions)) for (const raw of info.source_transcriptions) {
    const panel = record(raw)
    const scopeLabel = panel.scope === 'shared_context' ? '原书共享背景' : panel.scope === 'history_context' ? '原书历史背景' : '原书正文'
    const pageId = string(panel.source_page_id)
    const printed = string(panel.printed_page)
    if (safePageId(pageId) && !candidatePages.has(pageId)) candidatePages.set(pageId, printed)
    add(`${scopeLabel} · ${printed || pageId || '页码未标'}`,
      panel.transcription_zh ?? '此原书区域尚未提供中文转录，原始页码与区域信息已保留。')
  }
  if (Array.isArray(source.source_records)) for (const raw of source.source_records) {
    const original = record(record(raw).raw_source_record)
    const pageId = string(original.source_page_id)
    const printed = string(original.printed_page_label)
    if (safePageId(pageId) && !candidatePages.has(pageId)) candidatePages.set(pageId, printed)
  }
  if (info.body_coverage_category === 'source_has_no_product_body') add('资料覆盖说明', '来源未提供该型号的独立产品正文；原始区域与来源信息已保留。')
  else if (info.body_coverage_category === 'shared_context_only') add('资料覆盖说明', '此条目仅关联共享背景正文，来源未提供独立产品正文。')
  if (Array.isArray(info.shared_context_summaries_zh)) {
    add('共享背景资料', prose(info.shared_context_summaries_zh.map(item => record(item).summary_zh)))
  }
  for (const [key, label] of Object.entries(labels)) {
    add(label, prose(record(record(info.fields)[key]).value))
  }
  add('历史背景与出处', info.history_context_claims, true)
  add('r3 资料纠正', info.availability_correction, true)
  add('字段值与来源依据', info.fields, true)
  add('型号字段依据', source.field_basis, true)
  add('原书文字证据', Array.isArray(source.source_records) ? source.source_records.map(raw => {
    const item = record(raw), original = record(item.raw_source_record)
    return { source_record_id: item.source_record_id, source_page_id: original.source_page_id,
      printed_page_label: original.printed_page_label, evidence: original.evidence, notes: original.notes }
  }) : undefined, true)
  add('来源备注', prose(source.notes))
  add('阅读范围与限制', { reading_status: info.reading_status, body_coverage_category: info.body_coverage_category, production_year_claim_policy: info.production_year_claim_policy }, true)
  const assetIds = [...new Set([
    ...linked.assetIds.map(id => Object.hasOwn(archive.index.assets, `${id}:original`) ? `${id}:original` : id),
    ...linked.realPhotoIds, ...linked.opaqueDisplayIds,
  ])]
  const assets = assetIds.map(id => {
    const asset = archive.index.assets[id]
    if (!asset) return fail()
    return { id, role: asset.role, origin: asset.origin, url: cassetteAssetUrl(archive.summary.sha256, id), caption: asset.caption, source: asset.source }
  })
  const sourcePages: CassetteBookPageImage[] = []
  if (candidatePages.size > 0) {
    const resolved = await resolveArchiveContentRoot(archive.directory, archive.summary.sha256)
    if (resolved) {
      const available = await listAvailablePageFiles(resolved.contentRoot)
      for (const [pageId, printedPage] of candidatePages) {
        if (available.has(pageId)) {
          sourcePages.push({ pageId, printedPage, role: 'catalogue', url: cassettePageUrl(archive.summary.sha256, pageId) })
        }
      }
    }
  }
  const unknownFields: string[] = []
  if (source.production_year_verified !== true) unknownFields.push('生产年份未经验证；原书年份标注不等于生产年份。')
  if (source.all_possible_lengths_known !== true || source.lengths_complete !== true) unknownFields.push('全部供应时长未确定。')
  if (source.era === null) unknownFields.push('年代范围未知。')
  const available = source.availability_lengths_minutes, photographed = source.photographed_lengths_minutes
  const lengthsEvidence = Array.isArray(available)
    ? `来源明确列出的供应时长：${available.join('、')} 分钟。`
    : `全部供应时长未知。${Array.isArray(photographed) && photographed.length ? `照片标签出现 ${photographed.join('、')} 分钟；仅作该照片证据。` : ''}`
  const editionBasis = source.edition_basis === 'printed_book_entry_heading_not_global_production_year'
    ? '原书条目标题的年份标注；不是已验证的整体生产年份。' : text(source.edition_basis)
  const result: CassetteReferenceDetail = {
    referenceId, bookTitle: archive.summary.title, sourceVersion: archive.summary.sourceVersion,
    bookYearLabel: source.book_year_label === null || source.book_year_label === undefined ? null : String(source.book_year_label),
    editionBasis, lengthsEvidence, missingPrimaryReason: linked.missingPrimaryReason,
    sections, assets, unknownFields,
    ...(sourcePages.length ? { sourcePages } : {}),
  }
  if (Buffer.byteLength(JSON.stringify(result)) > 2 * 1024 * 1024) return fail()
  return result
}

/** 大档案在 Main 本地选择和流式校验；目录写入仍只走既有 Core/outbox 作者。 */
export function createCassetteCatalogService(options: {
  dataDirectory: () => string | undefined
  chooseArchive: () => Promise<string | null>
  request: CoreSupervisor['request']
  builtin?: BuiltinCassetteEncyclopedia
}) {
  const builtin = options.builtin ?? createBuiltinCassetteEncyclopedia()
  let active: { id?: string; controller: AbortController; progress: CassettePreviewProgress } | undefined
  const root = () => { const directory = options.dataDirectory(); if (!directory || !path.isAbsolute(directory)) return fail(); return path.join(directory, 'reference-archives') }
  const archives = new Map<string, { seal: string; archive: Promise<LoadedCassetteArchive> }>()
  const monographs = new Map<string, { seal: string; value: Promise<CassetteBookMonograph | null> }>()
  const pageMaps = new Map<string, { seal: string; contentRoot: string; pages: Map<string, { fileName: string; contentType: string }> }>()

  async function archiveSeal(sha256: string): Promise<{ key: string; directory: string; seal: string }> {
    const directory = root(), identity = await lstat(path.join(directory, sha256, 'manifest.json'), { bigint: true })
    if (!identity.isFile() || identity.isSymbolicLink()) return fail()
    const seal = [identity.dev, identity.ino, identity.size, identity.mtimeNs, identity.ctimeNs].join(':')
    return { key: path.join(directory, sha256), directory, seal }
  }

  async function archiveFor(sha256: string): Promise<LoadedCassetteArchive> {
    const { key, directory, seal } = await archiveSeal(sha256)
    const prior = archives.get(key)
    if (prior?.seal === seal) return prior.archive
    if (archives.size >= 4) archives.delete(archives.keys().next().value!)
    const archive = loadCassetteArchive(directory, sha256)
    archives.set(key, { seal, archive })
    try { return await archive } catch (error) { archives.delete(key); throw error }
  }

  return {
    controlPreview(request: CassettePreviewControl): CassettePreviewProgress | null {
      if (!active || request.id !== active.id) return null
      if (request.action === 'cancel') {
        active.controller.abort()
        active.progress = { stage: 'cancelling' }
      }
      return active.progress
    },
    async pick(id?: string): Promise<CassetteArchivePreview | null> {
      if (active) throw new Error('磁带资料档案正在校验，请等本次预览完成。')
      const controller = new AbortController()
      const job = active = { ...(id ? { id } : {}), controller, progress: { stage: 'choosing' } as CassettePreviewProgress }
      try {
        const selected = await options.chooseArchive()
        if (!selected || controller.signal.aborted) return null
        const context = await options.request('commandOutbox.context', {})
        const archive = await prepareCassetteArchive({ archivePath: selected, archiveRoot: root(), signal: controller.signal,
          onProgress(progress) { if (!controller.signal.aborted) job.progress = progress } })
        if (controller.signal.aborted) return null
        job.progress = { stage: 'baseline' }
        const history: CatalogHistory = await options.request('referenceCatalog.history', { bookId: archive.summary.bookId, offset: 0, limit: 25 })
        if (controller.signal.aborted) return null
        const preview: CatalogRevisionPreview = await options.request('referenceCatalog.previewArchive', {
          archiveSha256: archive.summary.sha256, expectedDatasetId: context.datasetId, expectedCurrentRevisionId: history.currentRevisionId,
        })
        if (controller.signal.aborted) return null
        return { summary: archive.summary, datasetId: context.datasetId, expectedCurrentRevisionId: preview.expectedCurrentRevisionId,
          baselineFingerprint: preview.baselineFingerprint, delta: preview.delta }
      } catch (error) {
        if (controller.signal.aborted) return null
        throw error
      } finally { active = undefined }
    },
    async builtinCatalog(): Promise<CassetteBuiltinCatalog | null> {
      return builtin.getCatalog().catch(() => null)
    },
    async fallbackPrimaryAssetId(sha256: string, referenceId: string): Promise<string | null> {
      if (!hash(sha256) || !isReferenceCatalogKey(referenceId)) return null
      return builtin.getFallbackPrimaryAssetId(sha256, referenceId).catch(() => null)
    },
    async detail(value: unknown): Promise<CassetteReferenceDetail> {
      const request = record(value)
      if (Object.keys(request).some(key => !['sha256', 'referenceId'].includes(key)) || !hash(request.sha256) || !isReferenceCatalogKey(request.referenceId)) return fail()
      const embedded = await builtin.getDetail(request.sha256, request.referenceId).catch(() => null)
      if (embedded) return embedded
      return projectCassetteReference(await archiveFor(request.sha256), request.referenceId)
    },
    async monograph(value: unknown): Promise<CassetteBookMonograph | null> {
      const request = record(value)
      if (Object.keys(request).some(key => key !== 'sha256') || !hash(request.sha256)) return null
      const embedded = await builtin.getMonograph(request.sha256).catch(() => null)
      if (embedded) return embedded
      try {
        const { key, seal } = await archiveSeal(request.sha256)
        const prior = monographs.get(key)
        if (prior?.seal === seal) return await prior.value
        if (monographs.size >= 4) monographs.delete(monographs.keys().next().value!)
        const pending = buildCassetteBookMonograph(key, request.sha256)
        monographs.set(key, { seal, value: pending })
        try { return await pending } catch { monographs.delete(key); return null }
      } catch {
        return null
      }
    },
    async image(urlValue: string, method: string): Promise<Response> {
      try {
        const url = new URL(urlValue)
        if (!['GET', 'HEAD'].includes(method) || url.protocol !== 'musicbridge:' || url.hostname !== 'app' || url.search || url.hash || url.username || url.password || url.port) return new Response(null, { status: 404 })
        const match = /^\/reference-assets\/([0-9a-f]{64})\/([^/]+)$/u.exec(url.pathname)
        if (!match) return new Response(null, { status: 404 })
        const sha256 = match[1]!, assetId = decodeURIComponent(match[2]!)
        if (!isReferenceCatalogKey(assetId)) return new Response(null, { status: 404 })
        const embedded = await builtin.readAsset(sha256, assetId).catch(() => null)
        if (embedded) {
          return new Response(method === 'HEAD' ? null : new Uint8Array(embedded.bytes), { headers: {
            'Content-Type': embedded.contentType, 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff',
          } })
        }
        const asset = await getCassetteArchiveAsset(await archiveFor(sha256), assetId)
        const fd = await open(asset.path, constants.O_RDONLY | constants.O_NOFOLLOW)
        try {
          const before = await fd.stat({ bigint: true })
          if (!before.isFile() || before.size < 1n || before.size > 32n * 1024n * 1024n) return new Response(null, { status: 404 })
          const bytes = await fd.readFile(), after = await fd.stat({ bigint: true }), named = await lstat(asset.path, { bigint: true })
          if (['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].some(key => before[key as keyof typeof before] !== after[key as keyof typeof after] || after[key as keyof typeof after] !== named[key as keyof typeof named])
            || createHash('sha256').update(bytes).digest('hex') !== asset.sha256) return new Response(null, { status: 404 })
          return new Response(method === 'HEAD' ? null : new Uint8Array(bytes), { headers: {
            'Content-Type': asset.contentType, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
          } })
        } finally { await fd.close() }
      } catch { return new Response(null, { status: 404 }) }
    },
    async pageImage(urlValue: string, method: string): Promise<Response> {
      try {
        const url = new URL(urlValue)
        if (!['GET', 'HEAD'].includes(method) || url.protocol !== 'musicbridge:' || url.hostname !== 'app' || url.search || url.hash || url.username || url.password || url.port) return new Response(null, { status: 404 })
        const match = /^\/reference-pages\/([0-9a-f]{64})\/([^/]+)$/u.exec(url.pathname)
        if (!match) return new Response(null, { status: 404 })
        const sha256 = match[1]!, pageId = decodeURIComponent(match[2]!)
        if (!safePageId(pageId)) return new Response(null, { status: 404 })
        const embedded = await builtin.readPage(sha256, pageId).catch(() => null)
        if (embedded) {
          return new Response(method === 'HEAD' ? null : new Uint8Array(embedded.bytes), { headers: {
            'Content-Type': embedded.contentType, 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff',
          } })
        }
        const { key, seal } = await archiveSeal(sha256)
        let cached = pageMaps.get(key)
        if (!cached || cached.seal !== seal) {
          const resolved = await resolveArchiveContentRoot(key, sha256)
          if (!resolved) return new Response(null, { status: 404 })
          const pages = await listAvailablePageFiles(resolved.contentRoot)
          if (pageMaps.size >= 4) pageMaps.delete(pageMaps.keys().next().value!)
          cached = { seal, contentRoot: resolved.contentRoot, pages }
          pageMaps.set(key, cached)
        }
        const entry = cached.pages.get(pageId)
        if (!entry) return new Response(null, { status: 404 })
        const pagesDir = path.resolve(cached.contentRoot, 'source', 'pages')
        const filePath = path.resolve(pagesDir, entry.fileName)
        if (!isWithinDirectory(pagesDir, filePath)) return new Response(null, { status: 404 })
        const fd = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
        try {
          const before = await fd.stat({ bigint: true })
          if (!before.isFile() || before.size < 1n || before.size > 32n * 1024n * 1024n) return new Response(null, { status: 404 })
          const bytes = method === 'HEAD' ? null : new Uint8Array(await fd.readFile())
          const after = await fd.stat({ bigint: true }), named = await lstat(filePath, { bigint: true })
          if (['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].some(k => before[k as keyof typeof before] !== after[k as keyof typeof after] || after[k as keyof typeof after] !== named[k as keyof typeof named])) {
            return new Response(null, { status: 404 })
          }
          return new Response(bytes, { headers: {
            'Content-Type': entry.contentType, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
          } })
        } finally { await fd.close() }
      } catch { return new Response(null, { status: 404 }) }
    },
  }
}

export function installCassetteCatalogHandlers<E>(options: {
  handle(channel: string, handler: (event: E, value?: unknown) => unknown): void
  requireTrusted(event: E): void
  service: Pick<ReturnType<typeof createCassetteCatalogService>, 'controlPreview' | 'pick' | 'detail' | 'image'>
    & Partial<Pick<ReturnType<typeof createCassetteCatalogService>, 'monograph' | 'pageImage' | 'builtinCatalog'>>
}): void {
  options.handle('cassetteCatalog:pick-archive', async (event, value) => {
    options.requireTrusted(event)
    if (value !== undefined && !isCollectionId(value)) throw new Error('磁带资料选择请求无效。')
    try { return await options.service.pick(value) } catch (error) {
      if (error instanceof Error && /(?:INVENTORY_CONFLICT|CONFLICT|STALE)/u.test(error.message)) throw new Error('目录基线或型号身份发生变化，请核对映射后重新预览。')
      throw new Error('完整磁带资料档案校验或预览失败；已有目录、库存和输入档案保留。')
    }
  })
  options.handle('cassetteCatalog:control-preview', (event, value) => {
    options.requireTrusted(event)
    const request = record(value)
    if (Object.keys(request).length !== 2 || !isCollectionId(request.id) || (request.action !== 'status' && request.action !== 'cancel')) throw new Error('资料预览操作无效。')
    return options.service.controlPreview({ id: request.id, action: request.action })
  })
  options.handle('cassetteCatalog:detail', async (event, value) => {
    options.requireTrusted(event)
    try { return await options.service.detail(value) } catch { return fail() }
  })
  options.handle('cassetteCatalog:book-monograph', async (event, value) => {
    options.requireTrusted(event)
    return options.service.monograph ? await options.service.monograph(value) : null
  })
  options.handle('cassetteCatalog:builtin-catalog', async (event) => {
    options.requireTrusted(event)
    return options.service.builtinCatalog ? await options.service.builtinCatalog() : null
  })
}
