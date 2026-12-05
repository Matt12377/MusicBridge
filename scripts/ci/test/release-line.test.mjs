import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { releaseLine } from '../release-line.mjs'

const commit = ref => execFileSync('git', ['rev-parse', ref], { encoding: 'utf8' }).trim()
test('5.2 主干、修复分支与发布标签都运行当前检查', () => {
  for (const ref of ['main', 'v5.2', 'codex/52-maintenance', '26/merge']) {
    assert.equal(releaseLine('.', { GITHUB_SHA: commit('HEAD'), GITHUB_REF_NAME: ref }), 'current')
  }
})
test('历史专题名继续使用原身份检查，错误提交拒绝运行', () => {
  assert.equal(releaseLine('.', { GITHUB_REF_NAME: 'main', GITHUB_HEAD_REF: 'codex/v39-integration-002' }), 'archive')
  assert.throws(() => releaseLine('.', { GITHUB_SHA: 'a'.repeat(40) }), /提交不一致/)
})

test('同一分支中只有发布点及其后续提交采用当前验证', t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'musicbridge-release-line-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', ['-C', directory, '-c', 'user.name=CI', '-c', 'user.email=ci@localhost', ...args], { encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  git('commit', '-q', '--allow-empty', '-m', '历史版本')
  const previous = git('rev-parse', 'HEAD')
  git('commit', '-q', '--allow-empty', '-m', '发布点')
  const base = git('rev-parse', 'HEAD')
  assert.equal(releaseLine(directory, {}, base), 'current')
  git('checkout', '-q', '--detach', previous)
  assert.equal(releaseLine(directory, {}, base), 'archive')
})
