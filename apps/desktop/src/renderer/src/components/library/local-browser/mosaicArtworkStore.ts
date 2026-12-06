/**
 * Apple Music 主题专属：本地音乐画廊墙持久化封面缓存（IndexedDB + 常驻内存 ObjectURL）。
 * - 每一张加载成功的封面会转为轻量二进制 Blob 持久存入 IndexedDB，并在整个会话内常驻内存 ObjectURL，
 *   切换页面、缩放、拖拽绝不卸载或淘汰。
 * - 下次打开应用时单事务一次性读出全部已存记录并绑定为磁盘背书 Blob ObjectURL（几乎零 JS 内存占用），
 *   秒开呈现全部已加载封面，不再反复走 IPC/SQLite/音频提图。
 * - 当专辑封面通过工作台修改或 revision 变化时，按 identity / albumId 精准失效。
 */

const DB_NAME = 'mousa-apple-mosaic-artwork-v1'
const DB_VERSION = 1
const STORE_NAME = 'covers'
const WRITE_FLUSH_DELAY_MS = 180
const WRITE_BATCH_IMMEDIATE_THRESHOLD = 16

interface StoredCoverRecord {
  readonly identity: string
  readonly albumId: string
  readonly blob: Blob
  readonly updatedAt: number
}

function dataUrlToBlob(dataUrl: string): Blob | null {
  if (!dataUrl.startsWith('data:')) return null
  const comma = dataUrl.indexOf(',')
  if (comma < 0) return null
  const header = dataUrl.slice(5, comma)
  if (!header.includes(';base64')) return null
  const mime = header.slice(0, header.indexOf(';')) || 'image/jpeg'
  try {
    const binary = atob(dataUrl.slice(comma + 1))
    const len = binary.length
    const bytes = new Uint8Array(len)
    for (let i = 0; i < len; i++) bytes[i] = binary.charCodeAt(i)
    return new Blob([bytes], { type: mime })
  } catch {
    return null
  }
}

export class MosaicArtworkStore {
  /** identity -> 持久化 ObjectURL 或 dataUrl（整个会话永不主动淘汰卸载） */
  private readonly urls = new Map<string, string>()
  /** albumId -> Set<identity>（用于单专辑封面更新时精准失效） */
  private readonly albumIdentities = new Map<string, Set<string>>()
  /** 写入队列：批量合入单次 IndexedDB readwrite 事务，消除磁盘逐条 fsync 卡顿 */
  private readonly pendingWrites = new Map<string, StoredCoverRecord>()
  private readonly listeners = new Set<() => void>()
  private writeTimer: ReturnType<typeof setTimeout> | undefined
  private dbPromise: Promise<IDBDatabase | null> | null = null
  private hydratePromise: Promise<number> | null = null
  private hydrated = false

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try { listener() } catch { /* ignore */ }
    }
  }

  get size(): number {
    return this.urls.size
  }

  get isHydrated(): boolean {
    return this.hydrated
  }

  has(identity: string): boolean {
    return this.urls.has(identity)
  }

  get(identity: string): string | undefined {
    return this.urls.get(identity)
  }

  private registerMemory(identity: string, albumId: string, url: string): void {
    this.urls.set(identity, url)
    let set = this.albumIdentities.get(albumId)
    if (!set) {
      set = new Set()
      this.albumIdentities.set(albumId, set)
    }
    set.add(identity)
  }

  /** 将已成功加载的封面立即存入常驻内存并排队持久化到 IndexedDB。 */
  saveFromDataUrl(identity: string, albumId: string, dataUrl: string): string {
    const existing = this.urls.get(identity)
    if (existing) return existing

    const blob = typeof Blob !== 'undefined' ? dataUrlToBlob(dataUrl) : null
    if (blob && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      const objectUrl = URL.createObjectURL(blob)
      this.registerMemory(identity, albumId, objectUrl)
      this.queuePersist({ identity, albumId, blob, updatedAt: Date.now() })
      return objectUrl
    }

    // 无 Blob/ObjectURL 环境（如纯 Node 单元测试）安全降级为内存直存
    this.registerMemory(identity, albumId, dataUrl)
    return dataUrl
  }

  /** 打开页面时一次性将 IndexedDB 中全部已保存封面载入常驻缓存。 */
  hydrateAll(): Promise<number> {
    if (this.hydratePromise) return this.hydratePromise
    this.hydratePromise = (async () => {
      try {
        const db = await this.openDb()
        if (!db) {
          this.hydrated = true
          return 0
        }
        const records = await new Promise<StoredCoverRecord[]>((resolve, reject) => {
          const tx = db.transaction(STORE_NAME, 'readonly')
          const store = tx.objectStore(STORE_NAME)
          const req = store.getAll()
          req.onsuccess = () => resolve((req.result as StoredCoverRecord[] | undefined) ?? [])
          req.onerror = () => reject(req.error ?? new Error('IndexedDB getAll failed'))
        })
        let loaded = 0
        const canCreateUrl = typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
        for (let i = 0; i < records.length; i++) {
          const rec = records[i]!
          if (!rec || !rec.identity || !rec.albumId || !rec.blob) continue
          if (this.urls.has(rec.identity)) continue
          if (!canCreateUrl) continue
          try {
            const url = URL.createObjectURL(rec.blob)
            this.registerMemory(rec.identity, rec.albumId, url)
            loaded++
          } catch {
            // 忽略单条损坏记录，后续自动重新拉取
          }
        }
        this.hydrated = true
        if (loaded > 0) this.notify()
        return loaded
      } catch {
        this.hydrated = true
        return 0
      }
    })()
    return this.hydratePromise
  }

  /** 精准移除某张损坏或已修改的封面（同步清理内存与 IndexedDB）。 */
  invalidateIdentity(identity: string, albumId?: string): void {
    const existing = this.urls.get(identity)
    if (existing) {
      this.urls.delete(identity)
      if (existing.startsWith('blob:') && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        try { URL.revokeObjectURL(existing) } catch { /* ignore */ }
      }
    }
    this.pendingWrites.delete(identity)
    if (albumId) {
      this.albumIdentities.get(albumId)?.delete(identity)
    }
    void this.deleteFromDb([identity])
  }

  /** 响应工作台封面修改事件：清理指定专辑或全库缓存。 */
  invalidateAlbum(albumId: string | null): void {
    if (albumId === null) {
      for (const url of this.urls.values()) {
        if (url.startsWith('blob:') && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
          try { URL.revokeObjectURL(url) } catch { /* ignore */ }
        }
      }
      this.urls.clear()
      this.albumIdentities.clear()
      this.pendingWrites.clear()
      void this.clearDb()
      this.notify()
      return
    }
    const keys = this.albumIdentities.get(albumId)
    if (!keys || keys.size === 0) return
    const removed = [...keys]
    this.albumIdentities.delete(albumId)
    for (const identity of removed) {
      const url = this.urls.get(identity)
      this.urls.delete(identity)
      this.pendingWrites.delete(identity)
      if (url?.startsWith('blob:') && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        try { URL.revokeObjectURL(url) } catch { /* ignore */ }
      }
    }
    void this.deleteFromDb(removed)
    this.notify()
  }

  private queuePersist(record: StoredCoverRecord): void {
    if (typeof indexedDB === 'undefined') return
    this.pendingWrites.set(record.identity, record)
    if (this.pendingWrites.size >= WRITE_BATCH_IMMEDIATE_THRESHOLD) {
      if (this.writeTimer !== undefined) {
        clearTimeout(this.writeTimer)
        this.writeTimer = undefined
      }
      void this.flushWrites()
      return
    }
    if (this.writeTimer !== undefined) return
    this.writeTimer = setTimeout(() => {
      this.writeTimer = undefined
      void this.flushWrites()
    }, WRITE_FLUSH_DELAY_MS)
  }

  private async flushWrites(): Promise<void> {
    if (this.pendingWrites.size === 0) return
    const batch = [...this.pendingWrites.values()]
    this.pendingWrites.clear()
    try {
      const db = await this.openDb()
      if (!db) return
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite')
        const store = tx.objectStore(STORE_NAME)
        for (let i = 0; i < batch.length; i++) {
          store.put(batch[i]!)
        }
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error ?? new Error('IndexedDB write failed'))
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB write aborted'))
      })
    } catch {
      // 磁盘写入失败不影响已常驻内存的封面展示
    }
  }

  private async deleteFromDb(identities: readonly string[]): Promise<void> {
    if (identities.length === 0 || typeof indexedDB === 'undefined') return
    try {
      const db = await this.openDb()
      if (!db) return
      await new Promise<void>(resolve => {
        const tx = db.transaction(STORE_NAME, 'readwrite')
        const store = tx.objectStore(STORE_NAME)
        for (const identity of identities) store.delete(identity)
        tx.oncomplete = () => resolve()
        tx.onerror = () => resolve()
        tx.onabort = () => resolve()
      })
    } catch {
      // ignore
    }
  }

  private async clearDb(): Promise<void> {
    if (typeof indexedDB === 'undefined') return
    try {
      const db = await this.openDb()
      if (!db) return
      await new Promise<void>(resolve => {
        const tx = db.transaction(STORE_NAME, 'readwrite')
        tx.objectStore(STORE_NAME).clear()
        tx.oncomplete = () => resolve()
        tx.onerror = () => resolve()
        tx.onabort = () => resolve()
      })
    } catch {
      // ignore
    }
  }

  private openDb(): Promise<IDBDatabase | null> {
    if (typeof indexedDB === 'undefined') return Promise.resolve(null)
    if (this.dbPromise) return this.dbPromise
    this.dbPromise = new Promise<IDBDatabase | null>(resolve => {
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION)
        req.onupgradeneeded = () => {
          const db = req.result
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME, { keyPath: 'identity' })
          }
        }
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => resolve(null)
      } catch {
        resolve(null)
      }
    })
    return this.dbPromise
  }
}

/** 整个应用生命周期内共享的单例画廊封面缓存（离页与重开均不卸载）。 */
export const mosaicArtworkStore = new MosaicArtworkStore()
