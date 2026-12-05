import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { buildStoragePolicy } from '../../apps/desktop/scripts/build-storage-root.mjs'

const external = '/Volumes/LifeWeave/Developer/CommandLine/tmp'
const hosted = process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted'
const within = (candidate, root) => candidate === root || candidate.startsWith(root + path.sep)

export function fixtureTemporaryRoot() {
  if (!hosted) {
    if (process.platform === 'darwin' && statSync('/Volumes/LifeWeave').dev === statSync('/').dev)
      throw new Error('合成测试必须使用已挂载的 LifeWeave 卷。')
    return external
  }
  const directory = path.resolve(process.env.TMPDIR ?? '')
  return buildStoragePolicy().check(directory, { mustExist: true })
}

/** 本机保留用例原本的路径范围；托管机只接受本作业批准的真实临时目录、源码和编译目录。 */
export function isFixturePath(value, localPrefix) {
  if (typeof value !== 'string') return false
  if (!hosted) return value.startsWith(localPrefix)
  if (!path.isAbsolute(value)) return false
  const candidate = value.replace(/\/+$/u, '') || '/'
  if (path.normalize(candidate) !== candidate) return false
  const temporary = fixtureTemporaryRoot()
  if (localPrefix.startsWith(external)) {
    if (!within(candidate, temporary)) return false
  } else if (process.env.GITHUB_WORKSPACE && within(candidate, process.env.GITHUB_WORKSPACE)) {
    return existsSync(candidate) && realpathSync(candidate) === candidate
  }
  try {
    const kind = lstatSync(candidate, { throwIfNoEntry: false })?.isFile() ? 'file' : 'directory'
    return buildStoragePolicy().check(candidate, { kind }) === candidate
  } catch { return false }
}
