import type { MousaDaily35Issue, MousaDaily35Item } from '@music-bridge/contracts'

const radarKinds = {
  heart_return: { label: '红心重温', group: 'returning' },
  rediscovery: { label: '时光回忆', group: 'returning' },
  repeat: { label: '高频偏爱', group: 'recent' },
  match: { label: '精准匹配', group: 'deep' },
  artist_deep: { label: '艺人深挖', group: 'deep' },
  adjacent: { label: '相邻兴趣', group: 'unexpected' },
  explore: { label: '宝藏探索', group: 'unexpected' },
} as const

const radarGroups = [
  { id: 'all', label: '全部' },
  { id: 'returning', label: '久违的喜欢' },
  { id: 'recent', label: '最近着迷' },
  { id: 'deep', label: '遗珠拾光' },
  { id: 'unexpected', label: '意外发现' },
] as const

export type Daily35GroupId = (typeof radarGroups)[number]['id']

export interface Daily35PlayRequest {
  issue: MousaDaily35Issue
  group: Daily35GroupId
  start?: MousaDaily35Item
  shuffle: boolean
}

export function radarLabel(item: MousaDaily35Item): string {
  const fallback = { core: '强匹配', adjacent: '相邻', explore: '探索' }
  return (item.radarKind && radarKinds[item.radarKind]?.label) || fallback[item.slotTier]
}

// 子歌单只是本期曲目的只读视图。保留原始槽位、实体和曲源，不能另建录音身份。
export function daily35Groups(items: readonly MousaDaily35Item[]) {
  return radarGroups.map(group => ({
    ...group,
    items: group.id === 'all' ? items : items.filter(item =>
      item.radarKind && radarKinds[item.radarKind]?.group === group.id,
    ),
  })).filter(group => group.items.length || group.id === 'all')
}

// 熟悉程度与推荐方向相互独立。旧期或替补缺少证据时不推测。
export function daily35Stats(items: readonly MousaDaily35Item[]) {
  let returning = 0
  let discovery = 0
  for (const { familiarity } of items) {
    if (familiarity === 'unheard_in_mousa') discovery++
    else if (familiarity === 'heard_unhearted' || familiarity === 'long_unheard' || familiarity === 'hearted') returning++
  }
  return { returning, discovery, unknown: items.length - returning - discovery }
}

export function daily35PlayItems(
  active: MousaDaily35Issue | null, request: Daily35PlayRequest,
): readonly MousaDaily35Item[] {
  if (!active || active.accountDomain !== request.issue.accountDomain || active.issueId !== request.issue.issueId
    || active.revision !== request.issue.revision) return []
  const items = daily35Groups(active.items).find(g => g.id === request.group)?.items ?? []
  const start = request.start
  if (!start) return items
  const index = items.findIndex(item => item.slotIndex === start.slotIndex
    && item.recording.recordingId === start.recording.recordingId)
  return index < 0 ? [] : items.slice(index)
}

export interface Daily35QueueBinding {
  queueId: string
  issueId: string
  revision: number
  accountDomain: string
  group: Daily35GroupId
  shuffled: boolean
}

// 只预告 Core 已经接受的队列项。全局随机会在切歌时重新抽取，不能把邻近曲目当作下一首。
export function daily35QueuePreview(
  issue: MousaDaily35Issue | null, binding: Daily35QueueBinding | null,
  state: Pick<import('@music-bridge/contracts').PlaybackSnapshot, 'queue' | 'shuffle' | 'repeatMode'> | null,
): string | undefined {
  if (!state || !binding || !issue || binding.accountDomain !== issue.accountDomain
    || binding.issueId !== issue.issueId || binding.revision !== issue.revision
    || state.queue.queueId !== binding.queueId) return
  const { items, index } = state.queue
  if (!items[index]) return
  const group = radarGroups.find(g => g.id === binding.group)?.label
  const label = binding.group === 'all' ? '今日私藏' : group
  const parts = [label]
  if (state.shuffle && items.length > 1) parts.push('播放器随机中')
  else {
    if (binding.shuffled) parts.push('已打乱顺序')
    const next = items[index + 1] ?? (state.repeatMode === 'all' && items.length > 1 ? items[0] : undefined)
    if (next?.track?.title) {
      const lead = state.repeatMode === 'one' ? '手动切歌' : '下一首'
      parts.push(lead + ' ' + [next.track.title, next.track.artists.join('、')].filter(Boolean).join(' — '))
    }
  }
  return parts.length > 1 ? parts.join(' · ') : undefined
}
