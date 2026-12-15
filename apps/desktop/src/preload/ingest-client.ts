import type { IngestApi } from '../shared/ingest.js'

// 文件路径只在原生拖放事件栈内获取，网页仅能一次性兑取该次拖入。
export function ingestClient(invoke:(channel:string,...args:unknown[])=>Promise<any>,getPath:(file:File)=>string):IngestApi {
  let listener:((ticket:string)=>void)|undefined
  let grant:{ticket:string;dir:string;until:number}|undefined
  const target=(e:DragEvent)=>e.isTrusted && e.target instanceof Element && e.target.closest('[data-mousa-ingest-drop]') && listener
  document.addEventListener('dragover',event=>{
    if(target(event)&&event.dataTransfer) {event.preventDefault();event.dataTransfer.dropEffect='copy'}
  },true)
  document.addEventListener('drop',event=>{
    if(!target(event))return
    event.preventDefault();event.stopPropagation()
    const files=event.dataTransfer?.files
    if(files?.length!==1||!(files[0] instanceof File))return
    const dir=getPath(files[0])
    if(!dir?.startsWith('/'))return
    grant={ticket:crypto.randomUUID(),dir,until:Date.now()+10000}
    listener?.(grant.ticket)
  },true)
  const request=(op:string,...args:unknown[])=>invoke('libraryIngest:command',op,...args)
  return {
    list:()=>request('list'),
    open:(id,category)=>request('open',id,category),
    choose:category=>request('choose',category),
    onDrop(handler){
      listener=handler
      return ()=>{if(listener===handler){listener=undefined;grant=undefined}}
    },
    async drop(ticket,category){
      const current=grant;grant=undefined
      if(!current||current.ticket!==ticket||current.until<Date.now())throw new Error('请重新拖入专辑目录。')
      return request('drop',current.dir,category)
    },
    prepare:(id,options,supplement)=>request('prepare',id,options,supplement),
    commit:(id,decision)=>request('commit',id,decision),
    retryScan:()=>request('retryScan'),
    progress:()=>request('progress'),
  }
}
