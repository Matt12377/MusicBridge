import path from 'node:path'
import {
  CredentialVault,
  CredentialVaultError,
  MAX_CREDENTIAL_LENGTH,
  type AsyncSafeStorage,
} from './credential-vault.js'

export interface RecognitionSecretsSnapshot {
  discogsToken: string | null
  acoustIdClientKey: string | null
  storageBackend: 'safe_storage' | 'memory_only'
  encryptionAvailable: boolean
}

export interface RecognitionSecretsUpdateInput {
  discogsToken?: string | null
  acoustIdClientKey?: string | null
}

export interface RecognitionSecretsCorePayload {
  discogsToken?: string | null
  acoustIdClientKey?: string | null
  storageBackend: 'safe_storage' | 'memory_only'
}

export class RecognitionSecretsError extends Error {
  constructor(
    readonly code: 'SAFE_STORAGE_UNAVAILABLE' | 'INVALID_CREDENTIAL' | 'STORAGE_FAILED',
    message: string,
  ) {
    super(message)
    this.name = 'RecognitionSecretsError'
  }
}

export interface RecognitionSecretsStore {
  readonly bundleFilePath: string
  readonly discogsFilePath: string
  readonly acoustIdFilePath: string
  readAll(): Promise<RecognitionSecretsSnapshot>
  applyUpdate(input: RecognitionSecretsUpdateInput): Promise<RecognitionSecretsCorePayload>
}

interface RecognitionSecretBundle {
  discogsToken: string | null
  acoustIdClientKey: string | null
}

function toUserError(error: unknown): RecognitionSecretsError {
  if (error instanceof RecognitionSecretsError) return error
  if (error instanceof CredentialVaultError) {
    if (error.code === 'SAFE_STORAGE_UNAVAILABLE') {
      return new RecognitionSecretsError(
        'SAFE_STORAGE_UNAVAILABLE',
        '系统钥匙串加密（safeStorage）当前不可用，已拒绝明文落盘保存识别源密钥。',
      )
    }
    if (error.code === 'INVALID_CREDENTIAL') {
      return new RecognitionSecretsError(
        'INVALID_CREDENTIAL',
        '识别源密钥格式无效（不可包含换行、空字符或超长内容）。',
      )
    }
    return new RecognitionSecretsError('STORAGE_FAILED', '保存或删除加密识别源密钥失败。')
  }
  return new RecognitionSecretsError('STORAGE_FAILED', '保存或删除加密识别源密钥失败。')
}

function validateOptionalSecret(raw: string | null | undefined, maxLen: number): string | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (
    trimmed.length > maxLen ||
    trimmed.length > MAX_CREDENTIAL_LENGTH ||
    trimmed.includes('\u0000') ||
    trimmed.includes('\n') ||
    trimmed.includes('\r')
  ) {
    throw new RecognitionSecretsError(
      'INVALID_CREDENTIAL',
      '识别源密钥格式无效（不可包含换行、空字符或超长内容）。',
    )
  }
  return trimmed
}

function parseBundle(raw: string): RecognitionSecretBundle | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const dg = typeof parsed.discogsToken === 'string' && parsed.discogsToken.trim() ? parsed.discogsToken.trim() : null
    const ac =
      typeof parsed.acoustIdClientKey === 'string' && parsed.acoustIdClientKey.trim()
        ? parsed.acoustIdClientKey.trim()
        : null
    return { discogsToken: dg, acoustIdClientKey: ac }
  } catch {
    return null
  }
}

export function createRecognitionSecretsStore(options: {
  dataDirectory: string
  storage: AsyncSafeStorage
}): RecognitionSecretsStore {
  const bundleFilePath = path.join(options.dataDirectory, 'recognition-secrets.credential')
  const discogsFilePath = path.join(options.dataDirectory, 'recognition-discogs.credential')
  const acoustIdFilePath = path.join(options.dataDirectory, 'recognition-acoustid.credential')

  // P1-E: 单一原子加密保险库文件，双密钥同步更新要么全成、要么全保持原状，杜绝半成功！
  const bundleVault = new CredentialVault({
    filePath: bundleFilePath,
    storage: options.storage,
  })
  // 兼容读取并清理早期分开存放的两个旧加密文件
  const legacyDiscogsVault = new CredentialVault({
    filePath: discogsFilePath,
    storage: options.storage,
  })
  const legacyAcoustIdVault = new CredentialVault({
    filePath: acoustIdFilePath,
    storage: options.storage,
  })

  let writeQueue: Promise<unknown> = Promise.resolve()
  function enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
    const run = writeQueue.then(task, task)
    writeQueue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  async function readCurrentBundle(): Promise<{
    ok: boolean
    errorCode?: 'SAFE_STORAGE_UNAVAILABLE' | 'STORAGE_FAILED'
    bundle: RecognitionSecretBundle
    encryptionAvailable: boolean
  }> {
    let encryptionAvailable = false
    try {
      encryptionAvailable = await options.storage.isAsyncEncryptionAvailable()
    } catch {
      encryptionAvailable = false
    }
    const primary = await bundleVault.read()
    if (primary.status === 'configured') {
      const parsed = parseBundle(primary.credential)
      if (parsed) {
        return { ok: true, bundle: parsed, encryptionAvailable }
      }
      // 3.5: 主加密包存在但内容异常时 fail-closed，绝不伪装为空或覆盖旧包！
      return {
        ok: false,
        errorCode: 'STORAGE_FAILED',
        bundle: { discogsToken: null, acoustIdClientKey: null },
        encryptionAvailable,
      }
    }
    if (primary.status !== 'missing') {
      // 3.5: 主加密包存在但暂时不可读/解密失败/钥匙串不可用 → 严禁回退旧路径或当空值处理！
      return {
        ok: false,
        errorCode: !encryptionAvailable || primary.status === 'unavailable' ? 'SAFE_STORAGE_UNAVAILABLE' : 'STORAGE_FAILED',
        bundle: { discogsToken: null, acoustIdClientKey: null },
        encryptionAvailable,
      }
    }

    // 仅当主加密包明确不存在（missing）时，才执行旧版双文件迁移读取
    const [legacyD, legacyA] = await Promise.all([
      legacyDiscogsVault.read(),
      legacyAcoustIdVault.read(),
    ])
    const legacyBad = (status: string): boolean => status !== 'configured' && status !== 'missing'
    if (legacyBad(legacyD.status) || legacyBad(legacyA.status)) {
      return {
        ok: false,
        errorCode: !encryptionAvailable ? 'SAFE_STORAGE_UNAVAILABLE' : 'STORAGE_FAILED',
        bundle: { discogsToken: null, acoustIdClientKey: null },
        encryptionAvailable,
      }
    }
    return {
      ok: true,
      bundle: {
        discogsToken: legacyD.status === 'configured' ? legacyD.credential : null,
        acoustIdClientKey: legacyA.status === 'configured' ? legacyA.credential : null,
      },
      encryptionAvailable,
    }
  }

  return {
    bundleFilePath,
    discogsFilePath,
    acoustIdFilePath,

    async readAll(): Promise<RecognitionSecretsSnapshot> {
      const { bundle, encryptionAvailable } = await readCurrentBundle()
      return {
        discogsToken: bundle.discogsToken,
        acoustIdClientKey: bundle.acoustIdClientKey,
        storageBackend: encryptionAvailable ? 'safe_storage' : 'memory_only',
        encryptionAvailable,
      }
    },

    applyUpdate(input: RecognitionSecretsUpdateInput): Promise<RecognitionSecretsCorePayload> {
      // 3.5: 串行化「读取 → 合并 → 原子写入」，彻底消除并发更新互相覆盖；任何前置校验或读取失败均零落盘！
      return enqueueWrite(async () => {
        // 先一次性校验两项输入；任何一项非法直接抛错，零磁盘写入！
        const nextDiscogsOpt = validateOptionalSecret(input.discogsToken, 256)
        const nextAcoustIdOpt = validateOptionalSecret(input.acoustIdClientKey, 128)

        const currentRead = await readCurrentBundle()
        if (!currentRead.ok) {
          throw new RecognitionSecretsError(
            currentRead.errorCode ?? 'STORAGE_FAILED',
            currentRead.errorCode === 'SAFE_STORAGE_UNAVAILABLE'
              ? '系统钥匙串加密（safeStorage）当前不可用，已拒绝写入以保护已有凭据。'
              : '无法读取现有加密识别源保险库，已拒绝写入以防覆盖另一项已有凭据。',
          )
        }

        const { bundle: current, encryptionAvailable } = currentRead
        const nextBundle: RecognitionSecretBundle = {
          discogsToken: nextDiscogsOpt !== undefined ? nextDiscogsOpt : current.discogsToken,
          acoustIdClientKey: nextAcoustIdOpt !== undefined ? nextAcoustIdOpt : current.acoustIdClientKey,
        }

        try {
          if (nextBundle.discogsToken === null && nextBundle.acoustIdClientKey === null) {
            await bundleVault.delete()
          } else {
            // 原子写入单文件（temp + 0600 + rename），加密或落盘失败时旧文件纹丝不动
            await bundleVault.save(JSON.stringify(nextBundle))
          }
          await Promise.all([
            legacyDiscogsVault.delete().catch(() => undefined),
            legacyAcoustIdVault.delete().catch(() => undefined),
          ])
        } catch (error) {
          throw toUserError(error)
        }

        const payload: RecognitionSecretsCorePayload = {
          storageBackend: encryptionAvailable ? 'safe_storage' : 'memory_only',
        }
        if (nextDiscogsOpt !== undefined) payload.discogsToken = nextDiscogsOpt
        if (nextAcoustIdOpt !== undefined) payload.acoustIdClientKey = nextAcoustIdOpt
        return payload
      })
    },
  }
}

export async function hydrateRecognitionSecretsToCore(options: {
  store: RecognitionSecretsStore
  setConfig: (payload: RecognitionSecretsCorePayload) => Promise<unknown>
}): Promise<void> {
  const snapshot = await options.store.readAll()
  await options.setConfig({
    discogsToken: snapshot.discogsToken,
    acoustIdClientKey: snapshot.acoustIdClientKey,
    storageBackend: snapshot.storageBackend,
  })
}
