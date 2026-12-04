import type { LocalAlbumFilter, LocalAlbumSummary, LocalWorkbenchApplyRequest, LocalWorkbenchArtworkCandidate, LocalWorkbenchArtworkRequest, LocalWorkbenchReceipt } from '@music-bridge/contracts'

type Api = typeof window.musicBridge
export type BatchAlbum = Pick<LocalAlbumSummary, 'id' | 'rootId' | 'revision' | 'title' | 'artists' | 'versionLabel' | 'year'>
export type BatchState = 'review' | 'ready' | 'skipped' | 'sending' | 'applied' | 'failed'
export type BatchSource = 'local' | 'online' | 'file'
export interface ArtworkChoice { hash: string; label: string; source: BatchSource; query: string; country: string; members?: string }
export interface ArtworkSuggestion extends ArtworkChoice { thumbnail: string; width: number; height: number }
export async function suggestedArtwork(candidate: LocalWorkbenchArtworkCandidate, choice: Omit<ArtworkChoice, 'hash'|'label'>): Promise<ArtworkSuggestion | null> {
  if (!candidate.contentSha256 || !candidate.previewUrl) return null
  const image = new Image(); image.src = candidate.previewUrl; await image.decode()
  const canvas = document.createElement('canvas'), scale = Math.min(1, 96 / Math.max(image.width, image.height))
  canvas.width = Math.max(1, Math.round(image.width * scale)); canvas.height = Math.max(1, Math.round(image.height * scale))
  const ctx = canvas.getContext('2d'); if (!ctx) return null
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
  return { ...choice, hash: candidate.contentSha256, label: candidate.label, width: candidate.width, height: candidate.height, thumbnail: canvas.toDataURL('image/jpeg', 0.72) }
}
export interface ArtworkBatchRow {
  batch: string
  index: number
  album: BatchAlbum
  state: BatchState
  choice?: ArtworkChoice
  suggestions?: ArtworkSuggestion[]
  lookup?: 'found' | 'empty' | 'failed'
  request?: LocalWorkbenchApplyRequest
  message: string
}
export interface ArtworkBatchHeader { datasetId: string; id: string; label: string; count: number }
export type AlbumScope = { rootId: string; filter: LocalAlbumFilter; query: string }

export function batchAlbum(album: BatchAlbum): BatchAlbum {
  return { id: album.id, rootId: album.rootId, revision: album.revision, title: album.title,
    artists: [...album.artists], versionLabel: album.versionLabel, year: album.year }
}

export async function enumerateArtworkBatch(api: Pick<Api, 'queryLocalAlbumsVersioned'>, scope: AlbumScope, current: () => boolean): Promise<BatchAlbum[]> {
  if (!api.queryLocalAlbumsVersioned) throw new Error('无法读取分页专辑。')
  const rows: BatchAlbum[] = [], ids = new Set<string>()
  let revision: string | undefined, expected: number | undefined
  for (;;) {
    const { revision: version, page } = await api.queryLocalAlbumsVersioned({ ...scope, offset: rows.length, limit: 100 })
    if (!current()) throw new Error('已停止读取专辑。')
    if (revision !== undefined && (version !== revision || expected !== page.total)) throw new Error('音乐库在分页时发生变化，请重新建立批次。')
    revision = version; expected = page.total
    for (const album of page.items) {
      if (ids.has(album.id) || album.rootId !== scope.rootId) throw new Error('专辑身份发生变化，请重新读取。')
      ids.add(album.id); rows.push(batchAlbum(album))
    }
    if (!page.hasMore && rows.length === expected) return rows
    if (!page.hasMore || !page.items.length) throw new Error('专辑列表读取不完整，请重试。')
  }
}
function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('mousa-coverdrop-artwork', 1)
    open.onupgradeneeded = () => {
      const db = open.result
      db.createObjectStore('headers', { keyPath: 'datasetId' })
      const rows = db.createObjectStore('rows', { keyPath: ['batch', 'index'] })
      rows.createIndex('batch', 'batch')
      db.createObjectStore('files')
    }
    open.onsuccess = () => resolve(open.result)
    open.onerror = () => reject(new Error('无法打开本机的批量补图记录。'))
  })
}
async function transaction<T>(stores: string[], mode: IDBTransactionMode, run: (tx: IDBTransaction, result: (value: T) => void) => void): Promise<T> {
  const db = await database()
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(stores, mode)
      let value: T
      tx.oncomplete = () => resolve(value)
      tx.onerror = tx.onabort = () => reject(new Error('本机批次记录保存失败，请检查可用空间。'))
      try { run(tx, next => { value = next }) } catch (error) { tx.abort(); reject(error) }
    })
  } finally { db.close() }
}
export async function batchHeader(datasetId: string): Promise<ArtworkBatchHeader | undefined> {
  return transaction(['headers'], 'readonly', (tx, set) => { const r = tx.objectStore('headers').get(datasetId); r.onsuccess = () => set(r.result) })
}
export async function batchRows(header: ArtworkBatchHeader): Promise<ArtworkBatchRow[]> {
  return transaction(['rows'], 'readonly', (tx, set) => {
    const r = tx.objectStore('rows').index('batch').getAll(header.id)
    r.onsuccess = () => set(r.result as ArtworkBatchRow[])
  })
}
export async function startArtworkBatch(datasetId: string, label: string, albums: readonly BatchAlbum[]): Promise<ArtworkBatchHeader> {
  if (!albums.length) throw new Error('这个范围里没有专辑。')
  const header: ArtworkBatchHeader = { datasetId, id: crypto.randomUUID(), label, count: albums.length }
  await transaction(['headers', 'rows'], 'readwrite', tx => {
    tx.objectStore('headers').add(header)
    albums.forEach((album, index) => tx.objectStore('rows').add({ batch: header.id, index, album: batchAlbum(album), state: 'review', message: '' } satisfies ArtworkBatchRow))
  })
  return header
}
export async function saveBatchRow(row: ArtworkBatchRow, file?: File | null): Promise<void> {
  await transaction(['rows', 'files'], 'readwrite', tx => {
    tx.objectStore('rows').put(row)
    if (file) tx.objectStore('files').put(file, [row.batch, row.index])
    else if (file === null || row.state === 'applied' || row.state === 'skipped') tx.objectStore('files').delete([row.batch, row.index])
  })
}
export async function batchFile(row: ArtworkBatchRow): Promise<File | undefined> {
  return transaction(['files'], 'readonly', (tx, set) => { const r = tx.objectStore('files').get([row.batch, row.index]); r.onsuccess = () => set(r.result) })
}
export async function finishArtworkBatch(header: ArtworkBatchHeader): Promise<void> {
  await transaction(['headers','rows','files'], 'readwrite', tx => {
    const request = tx.objectStore('headers').get(header.datasetId)
    request.onsuccess = () => {
      if (request.result?.id !== header.id) { tx.abort(); return }
      tx.objectStore('headers').delete(header.datasetId)
      const range = IDBKeyRange.bound([header.id, 0], [header.id, Number.MAX_SAFE_INTEGER])
      tx.objectStore('rows').delete(range); tx.objectStore('files').delete(range)
    }
  })
}
export async function artworkBinding(api: Api, datasetId: string, album: BatchAlbum): Promise<{ request: LocalWorkbenchArtworkRequest; members: string }> {
  // 目录重开、盘点或其他专辑保存可改变全库修订。按原根和不透明专辑 ID 重新取得本张的当前修订。
  const detail = await api.getLocalAlbumTracks({ albumKey: album.id, rootId: album.rootId, offset: 0, limit: 100 })
  const fresh = detail.album
  if (fresh.id !== album.id || fresh.rootId !== album.rootId || fresh.title !== album.title || fresh.year !== album.year
    || fresh.versionLabel !== album.versionLabel || JSON.stringify(fresh.artists) !== JSON.stringify(album.artists)) throw new Error('专辑或版本资料已变化，请重新核对。')
  const membersIds = detail.items.map(item => item.facts.track.id)
  while (membersIds.length < detail.total) {
    const page = await api.getLocalAlbumTracks({albumKey: album.id, rootId: album.rootId, offset: membersIds.length, limit: 100})
    if (page.album.revision !== fresh.revision || page.total !== detail.total || !page.items.length) throw new Error('曲目列表已变化，请重新核对。')
    membersIds.push(...page.items.map(item => item.facts.track.id))
  }
  if (!membersIds.length || membersIds.length !== detail.total || new Set(membersIds).size !== membersIds.length) throw new Error('无法核对原专辑的完整曲目。')
  const read = await api.localLibraryManagement('library.album.capture', { albumId: album.id, rootId: album.rootId, revision: fresh.revision })
  const captured = read.albums[0]
  if (read.datasetId !== datasetId || read.albums.length !== 1 || captured?.capture.albumId !== album.id) throw new Error('原专辑或版本已经变化，请重新核对。')
  if (captured.availability !== 'online') throw new Error('源目录离线，请恢复连接后重试。')
  const bytes = new TextEncoder().encode(JSON.stringify([album.rootId, album.id, membersIds.sort()]))
  const members = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2, '0')).join('')
  return { request: { datasetId, capture: { ...captured.capture } }, members }
}
export async function releaseBatchArtwork(api: Api, request: LocalWorkbenchArtworkRequest): Promise<void> {
  await api.findLocalWorkbenchArtwork({...request, releaseCandidates: true})
}
export async function artworkOptions(api: Api, binding: LocalWorkbenchArtworkRequest, source: BatchSource, query: string, country: string, file?: File): Promise<readonly LocalWorkbenchArtworkCandidate[]> {
  if (source === 'local') return api.findLocalWorkbenchArtwork(binding)
  if (source === 'online') {
    const capabilities = await api.localWorkbenchCapabilities()
    const route = capabilities.artworkSources.find(item => item.kind === 'aggregate' && item.availability.available)
      ?? capabilities.artworkSources.find(item => item.kind === 'provider' && item.availability.available)
    if (!route) throw new Error('在线来源当前不可用，可以选用本机图片。')
    return (await api.searchLocalWorkbenchArtwork({ ...binding, sourceId: route.id, query, country })).candidates
  }
  if (!file || !file.size || file.size > 4 * 1024 * 1024) throw new Error('请选择 4 MB 以内、可读取的图片。')
  return [await api.importLocalWorkbenchArtwork({ ...binding, bytes: new Uint8Array(await file.arrayBuffer()), mime: file.type || 'application/octet-stream', label: file.name })]
}
export function settleArtworkRow(row: ArtworkBatchRow, receipt: LocalWorkbenchReceipt | null): ArtworkBatchRow {
  if (!row.request || !receipt || receipt.commandId !== row.request.commandId || receipt.planId !== row.request.planId || receipt.planHash !== row.request.planHash || receipt.datasetId !== row.request.datasetId)
    return { ...row, state: 'sending', message: '正在核对原保存回执。' }
  const item = receipt.items.find(value => value.albumId === row.album.id)
  if (item?.state === 'applied') return { ...row, state: 'applied', message: '已保存到 Mousa。' }
  if (['failed','cancelled','not-written'].includes(item?.state ?? '') && receipt.state !== 'running') return { ...row, state: 'failed', message: item?.message || receipt.message || '此次保存未完成。' }
  return { ...row, state: 'sending', message: receipt.message || '原命令尚在核对中。' }
}
/** 派发前持久化原命令。重新进入时只核对或复送同一命令，逐张回执确认。 */
export async function applyArtworkRow(api: Api, datasetId: string, row: ArtworkBatchRow, persist = saveBatchRow): Promise<ArtworkBatchRow> {
  if (row.state === 'sending' && row.request) {
    let receipt = await api.readLocalWorkbenchReceipt(row.request)
    if (!receipt) receipt = await api.applyLocalWorkbenchPlan(row.request)
    const result = settleArtworkRow(row, receipt); await persist(result); return result
  }
  if (!row.choice || !['ready','failed'].includes(row.state)) return row
  const { request: binding, members } = await artworkBinding(api, datasetId, row.album)
  try {
    if (row.choice.members && row.choice.members !== members) throw new Error('这张专辑的曲目已变化，请重新核对封面。')
    const choice = row.choice, file = choice.source === 'file' ? await batchFile(row) : undefined
    const candidates = await artworkOptions(api, binding, choice.source, choice.query, choice.country, file)
    const candidate = candidates.find(item => item.albumId === row.album.id && item.contentSha256 === choice.hash)
    if (!candidate) throw new Error('此前选中的图片已变化，请重新选图。')
    const plan = await api.previewLocalWorkbenchArtwork({ ...binding, candidateId: candidate.candidateId })
    if (plan.state !== 'ready' || plan.albumIds.length !== 1 || plan.albumIds[0] !== row.album.id || plan.datasetId !== datasetId) throw new Error(plan.blockers[0] || '此专辑尚不能保存。')
    const request: LocalWorkbenchApplyRequest = { commandId: crypto.randomUUID(), datasetId, planId: plan.planId, expectedRevision: plan.revision,
      planHash: plan.planHash, contextFingerprint: plan.contextFingerprint, kind: 'artwork' }
    const sending: ArtworkBatchRow = { ...row, request, state: 'sending', message: '正在保存。' }
    await persist(sending)
    try {
      const result = settleArtworkRow(sending, await api.applyLocalWorkbenchPlan(request))
      await persist(result); return result
    } catch { return sending }
  } finally { await releaseBatchArtwork(api, binding) }
}
