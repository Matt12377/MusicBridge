import type { CanonicalReference, CassetteArchiveReadProgress, CatalogRevisionDelta, CatalogRevisionDetail, ImportReferenceArchiveCatalogRequest } from '@music-bridge/contracts'

/** 资料档案只通过来源身份和逻辑资产 ID 访问，不公开本地文件路径。 */
export interface CassetteArchiveSummary {
  sha256: string
  zipBytes: number
  bookId: string
  title: string
  sourceVersion: string
  itemCount: number
  assetCount: number
  primaryCount: number
  missingPrimaryCount: number
  realPhotoCount: number
  opaqueDisplayCount: number
}

export interface CassetteArchivePreview {
  summary: CassetteArchiveSummary
  datasetId: string
  expectedCurrentRevisionId: string | null
  baselineFingerprint: string
  delta: CatalogRevisionDelta
}

export interface CassetteReferenceAsset {
  id: string
  role: string
  origin: 'book' | 'real-photo-reference' | 'opaque-display'
  url: string
  caption: string
  source: string | null
}

export interface CassetteBookPageImage {
  pageId: string
  printedPage: string
  role: string
  url: string
}

export interface CassetteBookEssay {
  id: string
  title: string
  subtitle?: string
  printedPages: string
  body: string
  pages: readonly CassetteBookPageImage[]
  featuredBrand?: string
  featuredModelQuery?: string
}

export interface CassetteBookBrandChapter {
  brandKey: string
  displayName: string
  printedPage: string
  summary: string
  body: string
  introPage: CassetteBookPageImage | null
  chronologyPages: readonly CassetteBookPageImage[]
  featureArticle: CassetteBookEssay | null
}

export interface CassetteBookRefMeta {
  summary: string | null
  printedPage: string | null
  sourcePageId: string | null
  pageUrl: string | null
  bookYear: string | null
}

export interface CassetteBookMonograph {
  sha256: string
  bookTitle: string
  bookSubtitle: string
  sourceVersion: string
  coverPage: CassetteBookPageImage | null
  contentsPage: CassetteBookPageImage | null
  preface: CassetteBookEssay | null
  historyEssays: readonly CassetteBookEssay[]
  featureArticles: readonly CassetteBookEssay[]
  brandChapters: Record<string, CassetteBookBrandChapter>
  refMeta: Record<string, CassetteBookRefMeta>
}

export interface CassetteBuiltinCatalog {
  sha256: string
  bookId: string
  revisionId: string
  items: readonly CanonicalReference[]
  monograph: CassetteBookMonograph
}

export interface CassetteBookPublicApi {
  getMonograph(request: { sha256: string }): Promise<CassetteBookMonograph | null>
  getBuiltinCatalog?: () => Promise<CassetteBuiltinCatalog | null>
}

export interface CassetteReferenceDetail {
  referenceId: string
  bookTitle: string
  sourceVersion: string
  bookYearLabel: string | null
  editionBasis: string
  lengthsEvidence: string
  missingPrimaryReason: string | null
  sections: readonly { title: string; text: string; technical?: true }[]
  assets: readonly CassetteReferenceAsset[]
  unknownFields: readonly string[]
  sourcePages?: readonly CassetteBookPageImage[]
}

export type CassettePreviewProgress = CassetteArchiveReadProgress | { stage: 'choosing' | 'baseline' | 'cancelling' }
export interface CassettePreviewControl { id: string; action: 'status' | 'cancel' }

export interface CassetteCatalogApi {
  pickCassetteArchive(id?: string): Promise<CassetteArchivePreview | null>
  controlCassettePreview(request: CassettePreviewControl): Promise<CassettePreviewProgress | null>
  importCassetteArchive(request: ImportReferenceArchiveCatalogRequest): Promise<CatalogRevisionDetail>
  getCassetteReferenceDetail(request: { sha256: string; referenceId: string }): Promise<CassetteReferenceDetail>
}

export function cassetteAssetUrl(sha256: string, assetId: string): string {
  if (!/^[0-9a-f]{64}$/u.test(sha256) || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/u.test(assetId)) throw new Error('磁带资料图片身份无效。')
  return `musicbridge://app/reference-assets/${sha256}/${encodeURIComponent(assetId)}`
}

export function cassettePageUrl(sha256: string, pageId: string): string {
  if (!/^[0-9a-f]{64}$/u.test(sha256) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(pageId)) throw new Error('磁带原书页码身份无效。')
  return `musicbridge://app/reference-pages/${sha256}/${encodeURIComponent(pageId)}`
}
