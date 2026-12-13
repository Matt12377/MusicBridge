import { createHash, randomUUID } from 'node:crypto'
import { existsSync, closeSync, constants, fstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { isLocalAlbumPage, type LocalAlbumPage, type LocalAlbumQuery } from '@music-bridge/contracts'

// 仅保存一个已经通过原作者核验的公共分页。播放、成员和封面读取仍走各自的实时核验。
const maximum = 2 * 1024 * 1024
const sha = (value: string) => createHash('sha256').update(value).digest('hex')

export function readFirstPage(file: string, scope: string, query: LocalAlbumQuery): LocalAlbumPage | undefined {
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = fstatSync(fd)
      if (!info.isFile() || info.size > maximum || info.nlink !== 1 || (info.mode & 0o077) !== 0
          || (process.getuid && info.uid !== process.getuid())) return
      const body = readFileSync(fd, 'utf8')
      const page = body.slice(65)
      if (body[64] !== '\n' || body.slice(0, 64) !== sha(scope + page)) return
      const value: unknown = JSON.parse(page)
      if (isLocalAlbumPage(value, query)) return value
    } finally { closeSync(fd) }
  } catch { /* 缓存缺失或损坏时从原曲库重新读取。 */ }
}

export function saveFirstPage(file: string, scope: string, value: LocalAlbumPage): void {
  const next = file + '.' + randomUUID() + '.new'
  let created = false
  try {
    const page = JSON.stringify(value)
    if (Buffer.byteLength(page) + 65 > maximum) return
    const fd = openSync(next, 'wx', 0o600)
    created = true
    try { writeFileSync(fd, sha(scope + page) + '\n' + page) } finally { closeSync(fd) }
    renameSync(next, file)
    created = false
  } catch { /* 私有显示缓存写入失败不影响本次正常结果。 */ }
  finally { if (created) { try { unlinkSync(next) } catch { /* 只清理本次未发布的临时文件。 */ } } }
}

// 仅显式开启本机诊断时保存最近一笔汇总。永不写入曲名、查询、目录、身份或配对信息。
export function recordFirstPageTiming(file: string, kind: 'warm' | 'foreground' | 'retry',
  sample: { mode: string; ms: number; prepareMs?: number | undefined; count: number; total: number }): void {
  if (!existsSync(file + '.timing-enabled')) return
  const dest = file + '.' + kind + '.json', next = dest + '.' + randomUUID()
  let created = false
  try {
    const fd = openSync(next, 'wx', 0o600)
    created = true
    try { writeFileSync(fd, JSON.stringify({ at: Date.now(), ...sample })) } finally { closeSync(fd) }
    renameSync(next, dest)
    created = false
  } catch { /* 诊断故障不影响曲库。 */ }
  finally { if (created) { try { unlinkSync(next) } catch { /* 仅本次临时文件。 */ } } }
}
