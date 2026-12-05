import { spawnSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

// 5.2 首次发布后的提交已采用统一主干。已封存的专题分支继续使用原精确身份检查。
const releaseBase = 'fbb8eb9d26fead561fa78d7337e37c52d32a812e'
const archived = /^codex\/(?:v39-integration-|ci-report-|mbrs\d|mbm\d|tape-catalog-common|local-library-signed-stat-fix)/i

export function releaseLine(directory, env = process.env, base = releaseBase) {
  function git(...args) {
    const result = spawnSync('git', ['--no-replace-objects', '-C', directory, ...args], { encoding: 'utf8' })
    if (result.error || result.signal || result.status === null) throw new Error('无法读取本次提交的 Git 身份。')
    return result
  }
  const head = git('rev-parse', '--verify', 'HEAD')
  if (head.status !== 0 || (env.GITHUB_SHA && head.stdout.trim() !== env.GITHUB_SHA)) throw new Error('检出的提交与待检查提交不一致。')
  const refs = [env.GITHUB_HEAD_REF, env.GITHUB_REF_NAME, git('branch', '--show-current').stdout.trim()]
  if (refs.some(ref => ref && archived.test(ref))) return 'archive'
  const ancestry = git('merge-base', '--is-ancestor', base, head.stdout.trim())
  if (ancestry.status === 0) return 'current'
  if (ancestry.status === 1) return 'archive'
  throw new Error('缺少版本历史，无法选择验证流程。')
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const line = releaseLine(process.cwd())
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'line=' + line + '\n')
  console.log(line === 'current' ? '使用当前主干的完整验证。' : '使用历史专题的精确身份验证。')
}
