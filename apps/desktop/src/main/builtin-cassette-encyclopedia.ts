import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import path from 'node:path'
import type { CanonicalReference } from '@music-bridge/contracts'
import type { CassetteBookMonograph, CassetteBuiltinCatalog, CassetteReferenceDetail } from '../shared/cassette-catalog.js'

interface BuiltinEncyclopediaFile {
  version: number
  sha256: string
  bookId: string
  revisionId: string
  items: CanonicalReference[]
  monograph: CassetteBookMonograph
  details: Record<string, CassetteReferenceDetail>
  assetFiles: Record<string, string>
  pageFiles: Record<string, string>
}

interface LoadedEncyclopedia {
  rootDir: string
  data: BuiltinEncyclopediaFile
}

const DEFAULT_DEV_PACK_DIR = '/Volumes/LifeWeave/Developer/CommandLine/assets/cassette-encyclopedia-v1'
const MAX_JSON_BYTES = 24 * 1024 * 1024
const MAX_IMAGE_BYTES = 16 * 1024 * 1024
const MAX_LRU_ENTRIES = 96

function isWithinDirectory(rootDir: string, candidate: string): boolean {
  const rel = path.relative(rootDir, candidate)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

function contentTypeForPath(relPath: string): string {
  const ext = path.extname(relPath).toLowerCase()
  if (ext === '.webp') return 'image/webp'
  if (ext === '.png') return 'image/png'
  return 'image/jpeg'
}

async function readRegularFileSafe(rootDir: string, relPath: string, maxBytes: number): Promise<Buffer | null> {
  if (!relPath || path.isAbsolute(relPath) || relPath.includes('\\')) return null
  const fullPath = path.resolve(rootDir, relPath)
  if (!isWithinDirectory(rootDir, fullPath)) return null
  try {
    const before = await lstat(fullPath, { bigint: true })
    if (!before.isFile() || before.isSymbolicLink() || before.size < 1n || before.size > BigInt(maxBytes)) return null
    const fd = await open(fullPath, constants.O_RDONLY | constants.O_NOFOLLOW)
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

export function resolveBuiltinCassetteEncyclopediaCandidates(): string[] {
  const candidates: string[] = []
  const envDir = process.env.MOUSA_BUILTIN_CASSETTE_DIR?.trim()
  if (envDir) candidates.push(envDir)
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, 'cassette-encyclopedia'))
  }
  candidates.push(DEFAULT_DEV_PACK_DIR)
  return candidates
}

export interface BuiltinCassetteEncyclopedia {
  getCatalog(): Promise<CassetteBuiltinCatalog | null>
  getSha256(): Promise<string | null>
  getMonograph(sha256?: string): Promise<CassetteBookMonograph | null>
  getDetail(sha256: string, referenceId: string): Promise<CassetteReferenceDetail | null>
  readAsset(sha256: string, assetId: string): Promise<{ bytes: Buffer; contentType: string } | null>
  readPage(sha256: string, pageId: string): Promise<{ bytes: Buffer; contentType: string } | null>
  getFallbackPrimaryAssetId(sha256: string, referenceId: string): Promise<string | null>
}

export function createBuiltinCassetteEncyclopedia(
  resolveDirs: () => readonly string[] = resolveBuiltinCassetteEncyclopediaCandidates,
): BuiltinCassetteEncyclopedia {
  let loadPromise: Promise<LoadedEncyclopedia | null> | undefined
  const byteCache = new Map<string, { bytes: Buffer; contentType: string }>()

  async function load(): Promise<LoadedEncyclopedia | null> {
    if (!loadPromise) {
      loadPromise = (async () => {
        for (const candidate of resolveDirs()) {
          if (!candidate || !path.isAbsolute(candidate)) continue
          const raw = await readRegularFileSafe(candidate, 'encyclopedia.json', MAX_JSON_BYTES)
          if (!raw) continue
          try {
            const parsed = JSON.parse(raw.toString('utf8')) as BuiltinEncyclopediaFile
            if (parsed && parsed.version === 1 && typeof parsed.sha256 === 'string' && Array.isArray(parsed.items)) {
              return { rootDir: candidate, data: parsed }
            }
          } catch {
            // 尝试下一个候选目录
          }
        }
        return null
      })()
    }
    return loadPromise
  }

  async function readCached(rootDir: string, relPath: string): Promise<{ bytes: Buffer; contentType: string } | null> {
    const key = `${rootDir}::${relPath}`
    const hit = byteCache.get(key)
    if (hit) {
      byteCache.delete(key)
      byteCache.set(key, hit)
      return hit
    }
    const bytes = await readRegularFileSafe(rootDir, relPath, MAX_IMAGE_BYTES)
    if (!bytes) return null
    const entry = { bytes, contentType: contentTypeForPath(relPath) }
    if (byteCache.size >= MAX_LRU_ENTRIES) {
      const oldest = byteCache.keys().next().value
      if (oldest !== undefined) byteCache.delete(oldest)
    }
    byteCache.set(key, entry)
    return entry
  }

  return {
    async getCatalog() {
      const loaded = await load()
      if (!loaded) return null
      const { sha256, bookId, revisionId, items, monograph } = loaded.data
      return { sha256, bookId, revisionId, items, monograph }
    },
    async getSha256() {
      const loaded = await load()
      return loaded?.data.sha256 ?? null
    },
    async getMonograph(sha256?: string) {
      const loaded = await load()
      if (!loaded) return null
      if (sha256 && sha256 !== loaded.data.sha256) return null
      return loaded.data.monograph
    },
    async getDetail(sha256: string, referenceId: string) {
      const loaded = await load()
      if (!loaded || loaded.data.sha256 !== sha256) return null
      return loaded.data.details[referenceId] ?? null
    },
    async readAsset(sha256: string, assetId: string) {
      const loaded = await load()
      if (!loaded || loaded.data.sha256 !== sha256) return null
      const rel = loaded.data.assetFiles[assetId]
      if (!rel) return null
      return readCached(loaded.rootDir, rel)
    },
    async readPage(sha256: string, pageId: string) {
      const loaded = await load()
      if (!loaded || loaded.data.sha256 !== sha256) return null
      const rel = loaded.data.pageFiles[pageId]
      if (!rel) return null
      return readCached(loaded.rootDir, rel)
    },
    async getFallbackPrimaryAssetId(sha256: string, referenceId: string) {
      const loaded = await load()
      if (!loaded || loaded.data.sha256 !== sha256) return null
      const item = loaded.data.items.find(x => x.referenceId === referenceId)
      return item?.archive?.primaryAssetId ?? null
    },
  }
}
