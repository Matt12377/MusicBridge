import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'

export const RENDERER_SCHEME = 'musicbridge'
export const RENDERER_HOST = 'app'
export const RENDERER_ENTRY_PATH = '/index.html'

const MIME_TYPES: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.gif': 'image/gif',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.mp4': 'video/mp4',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}

function decodePathname(pathname: string): string | undefined {
  try {
    const decoded = decodeURIComponent(pathname)
    if (!decoded.startsWith('/') || decoded.includes('\u0000')) return undefined
    return decoded
  } catch {
    return undefined
  }
}

function isWithinRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

export function isAllowedRendererRequest(urlValue: string, method: string): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false
  try {
    const url = new URL(urlValue)
    const pathname = decodePathname(url.pathname)
    return (
      url.protocol === `${RENDERER_SCHEME}:` &&
      url.hostname === RENDERER_HOST &&
      url.port === '' &&
      url.username === '' &&
      url.password === '' &&
      url.search === '' &&
      url.hash === '' &&
      pathname !== undefined &&
      pathname !== '/'
    )
  } catch {
    return false
  }
}

export async function getRendererAssetPath(
  rendererRoot: string,
  requestPath: string,
): Promise<string> {
  const decoded = decodePathname(requestPath)
  if (!decoded || decoded === '/' || decoded.endsWith('/')) {
    throw new Error('Renderer asset path is not a file')
  }

  const root = await realpath(rendererRoot)
  const candidate = path.resolve(root, `.${decoded}`)
  if (!isWithinRoot(root, candidate)) throw new Error('Renderer asset traversal denied')

  const resolved = await realpath(candidate)
  if (!isWithinRoot(root, resolved)) throw new Error('Renderer asset symlink escape denied')
  const details = await stat(resolved)
  if (!details.isFile()) throw new Error('Renderer asset is not a file')
  return resolved
}

export function rendererContentType(requestPath: string): string {
  const extension = path.extname(requestPath).toLowerCase()
  return MIME_TYPES[extension] ?? 'application/octet-stream'
}

export type SingleByteRangeResult =
  | { status: 206; start: number; end: number; length: number }
  | { status: 416 }

/** 仅接受单个受控 bytes= 范围请求，供本地打包 MP4 视频在 musicbridge://app 下稳定起播与回退。 */
export function parseSingleByteRange(
  rangeHeader: string | null | undefined,
  totalSize: number,
): SingleByteRangeResult | undefined {
  if (!rangeHeader) return undefined
  if (!Number.isInteger(totalSize) || totalSize <= 0) return { status: 416 }
  const match = /^bytes=(\d*)-(\d*)$/u.exec(rangeHeader.trim())
  if (!match) return { status: 416 }
  const [, rawStart, rawEnd] = match
  if (!rawStart && !rawEnd) return { status: 416 }

  let start: number
  let end: number
  if (!rawStart) {
    const suffix = Number(rawEnd)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { status: 416 }
    start = Math.max(0, totalSize - suffix)
    end = totalSize - 1
  } else {
    start = Number(rawStart)
    end = rawEnd ? Number(rawEnd) : totalSize - 1
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return { status: 416 }
    if (start < 0 || start >= totalSize) return { status: 416 }
    if (end >= totalSize) end = totalSize - 1
    if (end < start) return { status: 416 }
  }
  return { status: 206, start, end, length: end - start + 1 }
}
