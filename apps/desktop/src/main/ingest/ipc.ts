import path from 'node:path'
import { dialog, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import type { CoreSupervisor } from '../core-supervisor.js'
import { IngestService } from './service.js'
import { desktopIngestPorts } from './ports.js'
import { CACHE_INBOX, CACHE_MOUNT, MOUNT } from './storage.js'
import { GateError, requireGate } from './rules.js'
import { ingestCategories, type Category, type InboxSource, type IngestOptions, type IngestDecision } from '../../shared/ingest.js'

function category(value:unknown):Category {
  requireGate(ingestCategories.includes(value as Category),'请选择音乐分类。')
  return value as Category
}
function inboxSource(value:unknown):InboxSource | undefined {
  if (value===undefined) return undefined
  requireGate(value==='cache' || value==='nas','不支持的待入库来源。')
  return value
}
export function ingestHandler(core:CoreSupervisor, trusted:(event:IpcMainInvokeEvent)=>BrowserWindow, directory:string) {
  const service=new IngestService(desktopIngestPorts(core,directory),MOUNT,{
    cacheInbox:path.join(CACHE_MOUNT,CACHE_INBOX),
    ledgerPath:path.join(directory,'ingest-imported-sources.json'),
  })
  let owner:Electron.WebFrameMain|null=null
  return async (event:IpcMainInvokeEvent, op:unknown, ...args:unknown[])=>{
    const window=trusted(event)
    const frame=event.senderFrame
    const recheck=()=>requireGate(frame && frame===window.webContents.mainFrame && frame===event.senderFrame && trusted(event)===window,'请在当前主窗口完成预检。')
    recheck()
    try {
      const [a,b,c]=args
      switch(op){
        case 'list':return await service.list(inboxSource(a))
        case 'progress':return service.progress()
        case 'pendingScan':return service.pendingScan()
        case 'open':
          requireGate(typeof a==='string','请选择预检目录。')
          {const result=await service.open(a,category(b));recheck();owner=frame;return result}
        case 'choose':
        case 'drop':{
          const cat=category(op==='choose'?a:b)
          let dir:string
          if(op==='choose'){
            const selection=await dialog.showOpenDialog(window,{title:'选择一个本地专辑目录',properties:['openDirectory']})
            if(selection.canceled || selection.filePaths.length!==1)return null
            dir=selection.filePaths[0]
          }else{
            requireGate(typeof a==='string' && a.startsWith('/') && a.length<=4096 && !/[\x00-\x1f]/u.test(a),'请重新拖入一个专辑目录。')
            dir=a
            const choice=await dialog.showMessageBox(window,{type:'question',buttons:['取消','开始预检'],defaultId:0,cancelId:0,
              message:'只读检查这个本地专辑目录？',detail:dir})
            if(choice.response!==1)return null
          }
          recheck(); const result=await service.importLocal(dir,cat);recheck();owner=frame;return result
        }
        case 'prepare':
          requireGate(owner===frame && typeof a==='string' && b && typeof b==='object' && typeof c==='boolean','预检会话已失效。')
          return await service.prepare(a,b as IngestOptions,c)
        case 'recognize':
          requireGate(owner===frame && typeof a==='string','预检会话已失效。')
          return await service.recognize(a)
        case 'commit':{
          requireGate(owner===frame && typeof a==='string' && b && typeof b==='object','请重新预检。')
          const sourceNote = service.isFromNasInbox(a)
            ? 'NAS 预检区原件将整目录移入隔离区并保留回滚清单。'
            : '原始文件夹留在原地不动（不移动、不修改、不删除）。'
          const choice=await dialog.showMessageBox(window,{type:'question',buttons:['取消','确认标准入库'],defaultId:0,cancelId:0,
            message:'将复验通过的版本发布到正式曲库？',detail:service.confirmation(a)+'\n\n'+sourceNote+'入库后只启动目标分类的增量扫描。'})
          requireGate(choice.response===1,'已取消入库。')
          recheck()
          return await service.commit(a,b as IngestDecision)
        }
        case 'retryScan':
          requireGate(owner===frame,'请在原窗口重试。')
          return await service.retryScan()
        default:throw new GateError('不支持的预检操作。')
      }
    }catch(e){
      throw new Error(e instanceof GateError?e.message:'预检未完成，请检查 NAS 挂载、文件权限和媒体服务状态。')
    }
  }
}
