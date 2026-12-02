import type { CollectionModel, Page } from '@music-bridge/contracts'

function csvCell(value: string | number | null | undefined): string {
  const text = value == null ? '' : String(value)
  return /[",\r\n]/u.test(text) ? `"${text.replace(/"/gu, '""')}"` : text
}

/** 两轮读取核对相同顺序和型号修订。只在完整且稳定的筛选结果上导出。 */
export async function inventoryCsv(read: (offset: number) => Promise<Page<CollectionModel>>) {
  const allModels: CollectionModel[] = []
  const seen = new Set<string>()
  const changed = () => new Error('导出期间库存有变化，请重新导出。')
  let total: number | undefined
  for (const verify of [false, true]) {
    let offset = 0
    do {
      const page = await read(offset)
      total ??= page.total
      const end = offset + page.items.length
      if (page.offset !== offset || total !== page.total || end > total ||
          page.hasMore !== (end < total) || (page.hasMore && end === offset)) throw changed()
      for (const [index, model] of page.items.entries()) {
        if (verify) {
          const saved = allModels[offset + index]
          if (!saved || saved.id !== model.id || saved.revision !== model.revision ||
              JSON.stringify(saved) !== JSON.stringify(model)) throw changed()
        } else {
          if (seen.has(model.id)) throw changed()
          seen.add(model.id)
          allModels.push(model)
        }
      }
      offset = end
    } while (offset < total)
  }
  const header = ['品牌', '型号', '版次', '年代', '格式', '磁带类型', '核实状态', '拥有总数', '未开封空白', '已拆空白', '已录音', '待登记旧录', '已预留', '待整理', '已知时长(分钟)']
  const rows = allModels.map((m) => [
    m.brand, m.name, m.edition, m.year ?? '', m.format, m.tapeType, m.identification,
    m.counts.total, m.counts.sealedBlank, m.counts.openedBlank, m.counts.recorded, m.counts.legacyUsed, m.counts.reserved, m.counts.unknown,
    m.lengths.filter((v): v is number => typeof v === 'number').join('/'),
  ].map(csvCell).join(','))
  const csv = [header.map(csvCell).join(','), ...rows].join('\r\n') + '\r\n'
  return { csv, count: allModels.length }
}
