import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { captureLocalAuditImplementation } from '../scripts/local-audit-implementation.mjs'

async function createFixtureRoot(t: test.TestContext): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mb-audit-impl-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const files: Record<string, string> = {
    'packages/contracts/src/local-catalog.ts': 'export const LOCAL = 1;\n',
    'packages/contracts/src/collection.ts': 'export const COLL = 1;\n',
    'packages/contracts/src/library.ts': 'export const LIB = 1;\n',
    'packages/contracts/src/audio-quality.ts': 'export const AQ = 1;\n',
    'packages/contracts/src/command-outbox.ts': 'export const CO = 1;\n',
    'packages/contracts/src/errors.ts': 'export const ERR = 1;\n',
    'packages/contracts/src/mobile-content.ts': 'export const MOBILE = 1;\n',
    'packages/contracts/src/playback.ts': 'export const PLAY = 1;\n',
    'packages/bridge-core/src/collection/local-catalog-store.ts': 'export const C = 1;\n',
    'packages/bridge-core/src/library/metadata-reader-types.ts': 'export const M = 1;\n',
    'packages/bridge-core/src/shared/errors.ts': 'export const E = 1;\n',
    'packages/bridge-core/src/stream/local-source-fence.ts': 'export const F = 1;\n',
    'packages/bridge-core/src/application/local-source-facts.ts': 'export const S = 1;\n',
    'packages/bridge-core/src/netease/request-scheduler.ts': 'export const NE = 1;\n',
    'packages/bridge-core/src/mobile/content-runtime.ts': 'export const MB = 1;\n',
    'packages/bridge-core/src/roon/client.ts': 'export const RN = 1;\n',
    'packages/bridge-core/src/runtime.ts': 'export const RT = 1;\n',
  }
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, content, 'utf8')
  }
  return root
}

test('captureLocalAuditImplementation ignores unrelated netease/mobile/roon/runtime edits', async (t) => {
  const root = await createFixtureRoot(t)
  const baseline = await captureLocalAuditImplementation(root)
  assert.match(baseline, /^[a-f0-9]{64}$/u)

  await writeFile(path.join(root, 'packages/bridge-core/src/netease/request-scheduler.ts'), 'export const NE = 2;\n')
  await writeFile(path.join(root, 'packages/bridge-core/src/mobile/content-runtime.ts'), 'export const MB = 2;\n')
  await writeFile(path.join(root, 'packages/bridge-core/src/roon/client.ts'), 'export const RN = 2;\n')
  await writeFile(path.join(root, 'packages/bridge-core/src/runtime.ts'), 'export const RT = 2;\n')
  await writeFile(path.join(root, 'packages/contracts/src/mobile-content.ts'), 'export const MOBILE = 2;\n')
  await writeFile(path.join(root, 'packages/contracts/src/playback.ts'), 'export const PLAY = 2;\n')

  assert.equal(await captureLocalAuditImplementation(root), baseline)
})

test('captureLocalAuditImplementation invalidates when local audit implementation or contract changes', async (t) => {
  const root = await createFixtureRoot(t)
  const baseline = await captureLocalAuditImplementation(root)

  await writeFile(path.join(root, 'packages/bridge-core/src/collection/local-catalog-store.ts'), 'export const C = 2;\n')
  const afterCollection = await captureLocalAuditImplementation(root)
  assert.notEqual(afterCollection, baseline)

  await writeFile(path.join(root, 'packages/bridge-core/src/library/metadata-reader-types.ts'), 'export const M = 2;\n')
  const afterLibrary = await captureLocalAuditImplementation(root)
  assert.notEqual(afterLibrary, afterCollection)

  await writeFile(path.join(root, 'packages/contracts/src/local-catalog.ts'), 'export const LOCAL = 2;\n')
  const afterContract = await captureLocalAuditImplementation(root)
  assert.notEqual(afterContract, afterLibrary)
})

test('captureLocalAuditImplementation succeeds on real repository root', async () => {
  const repoRoot = path.resolve(import.meta.dirname, '../../..')
  const digest = await captureLocalAuditImplementation(repoRoot)
  assert.match(digest, /^[a-f0-9]{64}$/u)
})

test('封面队列升级沿用核验版本，归属与审计逻辑变更仍使缓存失效', async t => {
  const root = await createFixtureRoot(t)
  const dir = path.join(root, 'packages/bridge-core/src/collection/local-album-browser')
  await mkdir(dir)
  const queue = path.join(dir, 'artwork-background-queue.ts')
  await writeFile(queue, 'v1')
  const before = await captureLocalAuditImplementation(root)
  const old = await captureLocalAuditImplementation(root, true)
  await writeFile(queue, 'v2')
  assert.equal(await captureLocalAuditImplementation(root), before)
  assert.notEqual(await captureLocalAuditImplementation(root, true), old)
  await writeFile(path.join(dir, 'artwork-membership-projection.ts'), 'v2')
  assert.notEqual(await captureLocalAuditImplementation(root), before)
})
