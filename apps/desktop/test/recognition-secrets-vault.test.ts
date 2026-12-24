import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { AsyncSafeStorage } from '../src/main/credential-vault.js'
import {
  createRecognitionSecretsStore,
  hydrateRecognitionSecretsToCore,
  RecognitionSecretsError,
} from '../src/main/recognition-secrets.js'

function makeTempDir(prefix: string): string {
  const base = process.env.TMPDIR && fs.existsSync(process.env.TMPDIR) ? process.env.TMPDIR : os.tmpdir()
  return fs.mkdtempSync(path.join(base, prefix))
}

function makeMockSafeStorage(options: {
  available?: boolean
  failEncrypt?: () => boolean
  failDecrypt?: () => boolean
  encryptDelayMs?: number
} = {}): AsyncSafeStorage {
  const available = options.available ?? true
  return {
    async isAsyncEncryptionAvailable() {
      return available
    },
    async encryptStringAsync(value: string) {
      if (options.encryptDelayMs) {
        await new Promise((r) => setTimeout(r, options.encryptDelayMs))
      }
      if (options.failEncrypt?.()) {
        throw new Error('injected encryption failure')
      }
      // 可逆混淆（模拟密文）：确保磁盘上绝无明文出现
      const reversed = Buffer.from(value, 'utf8').map((b) => b ^ 0x5a)
      return Buffer.concat([Buffer.from('ENC1:'), reversed])
    },
    async decryptStringAsync(buf: Buffer) {
      if (options.failDecrypt?.()) {
        throw new Error('injected transient decrypt failure')
      }
      assert.equal(buf.subarray(0, 5).toString('ascii'), 'ENC1:')
      const plain = Buffer.from(buf.subarray(5).map((b) => b ^ 0x5a)).toString('utf8')
      return { result: plain, shouldReEncrypt: false }
    },
  }
}

test('P0-3 & P1-E RecognitionSecretsStore encrypts atomically via safeStorage (0600, zero plaintext), prevents half-saved dual updates, guards read failures, serializes concurrent writes, and fails closed', async (t) => {
  const dir = makeTempDir('mousa-rec-vault-')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  let shouldFailEncrypt = false
  let shouldFailDecrypt = false
  const store = createRecognitionSecretsStore({
    dataDirectory: dir,
    storage: makeMockSafeStorage({
      available: true,
      failEncrypt: () => shouldFailEncrypt,
      failDecrypt: () => shouldFailDecrypt,
      encryptDelayMs: 5,
    }),
  })

  // 1. 初始为空但报告 safe_storage
  const initial = await store.readAll()
  assert.equal(initial.discogsToken, null)
  assert.equal(initial.acoustIdClientKey, null)
  assert.equal(initial.storageBackend, 'safe_storage')

  // 2. 原子保存两把密钥：单文件 0600 权限且磁盘零明文
  const savedPayload = await store.applyUpdate({
    discogsToken: 'DISCOGS_VAULT_SECRET_AAA',
    acoustIdClientKey: 'ACOUSTID_VAULT_SECRET_BBB',
  })
  assert.equal(savedPayload.storageBackend, 'safe_storage')
  assert.equal(savedPayload.discogsToken, 'DISCOGS_VAULT_SECRET_AAA')
  assert.equal(savedPayload.acoustIdClientKey, 'ACOUSTID_VAULT_SECRET_BBB')

  const bundleStat = fs.statSync(store.bundleFilePath)
  assert.equal(bundleStat.mode & 0o777, 0o600)
  const rawBytes = fs.readFileSync(store.bundleFilePath).toString('latin1')
  assert.ok(!rawBytes.includes('DISCOGS_VAULT_SECRET_AAA'))
  assert.ok(!rawBytes.includes('ACOUSTID_VAULT_SECRET_BBB'))

  // 3. P1-E 故障注入 A：双项更新时第 2 项非法 → 整体拒绝，第 1 项旧值保持不变（绝不半成功！）
  await assert.rejects(
    () =>
      store.applyUpdate({
        discogsToken: 'DISCOGS_NEW_SHOULD_NOT_STICK',
        acoustIdClientKey: 'BAD_KEY_WITH_NEWLINE\n123',
      }),
    (err: unknown) => err instanceof RecognitionSecretsError && err.code === 'INVALID_CREDENTIAL',
  )
  const afterInvalidDual = await store.readAll()
  assert.equal(afterInvalidDual.discogsToken, 'DISCOGS_VAULT_SECRET_AAA')
  assert.equal(afterInvalidDual.acoustIdClientKey, 'ACOUSTID_VAULT_SECRET_BBB')

  // 4. P1-E 故障注入 B：双项更新时加密失败 → 整体失败，磁盘上旧值完全不变！
  shouldFailEncrypt = true
  await assert.rejects(
    () =>
      store.applyUpdate({
        discogsToken: 'DISCOGS_FAIL_NEW',
        acoustIdClientKey: 'ACOUSTID_FAIL_NEW',
      }),
    (err: unknown) => err instanceof RecognitionSecretsError && err.code === 'STORAGE_FAILED',
  )
  shouldFailEncrypt = false
  const afterEncryptFail = await store.readAll()
  assert.equal(afterEncryptFail.discogsToken, 'DISCOGS_VAULT_SECRET_AAA')
  assert.equal(afterEncryptFail.acoustIdClientKey, 'ACOUSTID_VAULT_SECRET_BBB')

  // 4.5 Round-3 3.5 故障注入 C：短暂读取/解密失败时，单项保存或单项清空都必须拒绝写入，原双项完整保留！
  shouldFailDecrypt = true
  await assert.rejects(
    () => store.applyUpdate({ discogsToken: 'DISCOGS_OVERWRITE_DURING_READ_FAIL' }),
    (err: unknown) => err instanceof RecognitionSecretsError && err.code === 'STORAGE_FAILED',
  )
  await assert.rejects(
    () => store.applyUpdate({ discogsToken: null }),
    (err: unknown) => err instanceof RecognitionSecretsError && err.code === 'STORAGE_FAILED',
  )
  shouldFailDecrypt = false
  const afterDecryptFail = await store.readAll()
  assert.equal(afterDecryptFail.discogsToken, 'DISCOGS_VAULT_SECRET_AAA', '读失败后单改或清空绝不可抹掉第一项')
  assert.equal(afterDecryptFail.acoustIdClientKey, 'ACOUSTID_VAULT_SECRET_BBB', '读失败后单改或清空绝不可抹掉第二项')

  // 4.6 Round-3 3.5 并发分别更新两项：串行队列保证两项修改均保留，互不覆盖！
  await Promise.all([
    store.applyUpdate({ discogsToken: 'DISCOGS_CONCURRENT_1' }),
    store.applyUpdate({ acoustIdClientKey: 'ACOUSTID_CONCURRENT_2' }),
  ])
  const afterConcurrent = await store.readAll()
  assert.equal(afterConcurrent.discogsToken, 'DISCOGS_CONCURRENT_1')
  assert.equal(afterConcurrent.acoustIdClientKey, 'ACOUSTID_CONCURRENT_2')
  // 恢复回 AAA/BBB 供后续断言
  await store.applyUpdate({
    discogsToken: 'DISCOGS_VAULT_SECRET_AAA',
    acoustIdClientKey: 'ACOUSTID_VAULT_SECRET_BBB',
  })

  // 5. 模拟重启后从加密保险库恢复到 Core 运行内存
  let hydrated: Record<string, unknown> | null = null
  await hydrateRecognitionSecretsToCore({
    store,
    setConfig: async (payload) => {
      hydrated = { ...payload }
    },
  })
  assert.deepEqual(hydrated, {
    discogsToken: 'DISCOGS_VAULT_SECRET_AAA',
    acoustIdClientKey: 'ACOUSTID_VAULT_SECRET_BBB',
    storageBackend: 'safe_storage',
  })

  // 6. 清除单把保留另一把，再全清除后彻底删除保险库文件
  await store.applyUpdate({ discogsToken: null })
  const afterClearOne = await store.readAll()
  assert.equal(afterClearOne.discogsToken, null)
  assert.equal(afterClearOne.acoustIdClientKey, 'ACOUSTID_VAULT_SECRET_BBB')
  await store.applyUpdate({ acoustIdClientKey: null })
  assert.equal(fs.existsSync(store.bundleFilePath), false)

  // 7. safeStorage 不可用时 fail-closed，严禁明文落盘
  const unavailableDir = makeTempDir('mousa-rec-vault-unavail-')
  t.after(() => fs.rmSync(unavailableDir, { recursive: true, force: true }))
  const lockedStore = createRecognitionSecretsStore({
    dataDirectory: unavailableDir,
    storage: makeMockSafeStorage({ available: false }),
  })
  await assert.rejects(
    () => lockedStore.applyUpdate({ discogsToken: 'MUST_NOT_WRITE_PLAIN' }),
    (err: unknown) => err instanceof RecognitionSecretsError && err.code === 'SAFE_STORAGE_UNAVAILABLE',
  )
  assert.equal(fs.existsSync(lockedStore.bundleFilePath), false, 'safeStorage 不可用时不得创建任何密钥文件')
})
