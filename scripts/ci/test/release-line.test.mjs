import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { releaseLine } from '../release-line.mjs'

const commit = ref => execFileSync('git', ['rev-parse', ref], { encoding: 'utf8' }).trim()
test('5.2 主干、修复分支与发布标签都运行当前检查', () => {
  for (const ref of ['main', 'v5.2', 'codex/52-maintenance', '26/merge']) {
    assert.equal(releaseLine('.', { GITHUB_SHA: commit('HEAD'), GITHUB_REF_NAME: ref }), 'current')
  }
})
test('历史专题名和旧提交继续使用原身份检查，错误提交拒绝运行', () => {
  assert.equal(releaseLine('.', { GITHUB_REF_NAME: 'main', GITHUB_HEAD_REF: 'codex/v39-integration-002' }), 'archive')
  assert.throws(() => releaseLine('.', { GITHUB_SHA: 'a'.repeat(40) }), /提交不一致/)
})
