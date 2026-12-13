/** 退役的整理器只供核对原回执和停止旧任务。目录添加、管理和扫描有各自的入口。 */
const historyCommands = new Set([
  'localWorkbench.read', 'localWorkbench.plan.receipt', 'localWorkbench.plan.cancel',
  'localLyrics.inventory', 'localLyrics.receipt', 'localLyrics.session.read', 'localLyrics.cancel',
  'localLyrics.job.read', 'localLyrics.job.stop',
])

export function isLibraryHistoryCommand(command: string): boolean {
  return historyCommands.has(command)
}

/** 曲库管理仍可添加目录、修改扫描设置，并核对或终止原批次。 */
export function isRetiredProcessingCommand(command: string): boolean {
  return command === 'library.ai.start' || command === 'library.cue.start'
    || command === 'library.job.resume' || command === 'library.job.retry'
}
