import { computed, inject, ref, shallowRef, type InjectionKey } from 'vue'
import type {
  LibraryManualAction,
  LibraryManualStatus,
  LibraryGovernanceIssueItem,
  LocalAlbumSummary,
  MousaRecordingSummary,
} from '@music-bridge/contracts'
import type { useLibraryGovernance } from './composables/application/useLibraryGovernance.js'

type Editor = ReturnType<typeof useLibraryGovernance>
export interface EditTrack { id:string; title:string }
export const correctionsKey: InjectionKey<ReturnType<typeof manualCorrections>> = Symbol('manual-corrections')
export const useCorrections = () => inject(correctionsKey, undefined)

export function normalizeLocalRevealTrackId(raw?: string | null): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const prefixed = /^(?:mt|lt):[^:]+:([^:]+)/u.exec(trimmed)
  if (prefixed?.[1]) return prefixed[1]
  if (trimmed.startsWith('local:')) {
    const bare = trimmed.slice(6).trim()
    return bare || undefined
  }
  return trimmed
}

export function localRevealTrackIdFromRecording(recording?: MousaRecordingSummary | null): string | undefined {
  if (!recording) return undefined
  const localSrc = recording.sources.find(s => s.sourceKind === 'local')
  if (!localSrc) return undefined
  return normalizeLocalRevealTrackId(localSrc.parentTrackId || localSrc.trackId || localSrc.sourceEntityId)
}

export function manualCorrections(editor: Editor, changed:()=>void) {
  const state=shallowRef<LibraryManualStatus>({enabled:false})
  const groups=computed(()=>new Map(state.value.groups))
  const reviews=computed(()=>new Map(state.value.reviews))
  const album=shallowRef<LocalAlbumSummary>()
  const tracks=shallowRef<readonly EditTrack[]>([])
  const chinese=ref(false)
  const error=ref(''), pending=ref(false), revealing=ref(false)
  let seq=0, generation=0, revealSeq=0
  const backend = () => {
    const api = window.musicBridge?.libraryGovernance
    if (!api?.manualAction) throw new Error('媒体处理中心尚未就绪')
    return api
  }
  async function refresh() {
    const n=++generation
    const value=await backend()?.manualAction?.({action:'settings'})
    if(value && generation===n) state.value=value
  }
  async function perform(payload: LibraryManualAction) {
    if(pending.value)return false
    pending.value=true
    error.value=''
    try {
      await backend().manualAction(payload)
      await refresh()
      if (payload.action==='group'||payload.action==='hide'||payload.action==='unhide') changed()
      return true
    } catch(e) { error.value=e instanceof Error?e.message:'保存失败，请重试'; return false }
    finally { pending.value=false }
  }
  function reviewKey(item:LibraryGovernanceIssueItem) {
    return JSON.stringify([item.bucket,item.id])
  }
  async function open(kind:'cover'|'lyrics'|'info',id?:string|null,source?:LocalAlbumSummary,items?:readonly EditTrack[]) {
    if(!id || editor.manualEditSaving.value || editor.coverApplyingUrl.value || editor.lyricsApplyingId.value)return
    const request=++seq
    pending.value=true; error.value=''
    try {
      const result=await backend().manualAction({action:'inspect',trackId:id})
      if (request!==seq)return
      const item=result.item
      if(item?.trackId!==id) throw new Error('未找到原曲目')
      state.value={...state.value,enabled:result.enabled}
      editor.actionError.value=''
      editor.actionNotice.value=''
      chinese.value=result.chinese===true
      album.value=source
      tracks.value=items??[]
      if (kind==='lyrics') void editor.openLyricsModal({...item,id:'manual-lyrics:'+id,bucket:'missing-lyrics'})
      else if (kind==='cover') void editor.openCoverPicker({...item,id:'manual-cover:'+id,bucket:'low-res-artwork',
        album:source?.title||item.album||'', relativePath:item.relativePath.split('/').slice(0,-1).join('/')})
      else editor.openManualEdit({...item,album:item.album||source?.title||'',artist:item.artist||source?.artists.join('; ')||''})
    } catch(e) { if (request===seq)error.value=e instanceof Error?e.message:'读取失败，请重试' }
    finally { if (request===seq)pending.value=false }
  }
  async function reveal(id?: string | null): Promise<boolean> {
    const trackId = normalizeLocalRevealTrackId(id)
    if (!trackId || revealing.value) return false
    const request = ++revealSeq
    revealing.value = true
    error.value = ''
    try {
      const api = backend()
      if (typeof api.revealInFinder !== 'function') throw new Error('当前环境不支持在访达中打开')
      const result = await api.manualAction({ action: 'inspect', trackId })
      if (request !== revealSeq) return false
      const item = result.item
      if (!item?.rootId || !item.relativePath) throw new Error('未找到该曲目的本地文件路径')
      const res = await api.revealInFinder({ rootId: item.rootId, relativePath: item.relativePath })
      if (request !== revealSeq) return false
      if (!res.revealed) {
        error.value = `磁盘路径当前不可访问（请确认硬盘或 NAS 已挂载）：${res.fullPath}`
        return false
      }
      return true
    } catch (e) {
      if (request === revealSeq) {
        error.value = e instanceof Error ? e.message : '无法在访达中打开所在文件夹'
      }
      return false
    } finally {
      if (request === revealSeq) revealing.value = false
    }
  }
  return {open,reveal,perform,refresh,reviewKey,state,groups,reviews,album,tracks,chinese,error,pending,revealing}
}
