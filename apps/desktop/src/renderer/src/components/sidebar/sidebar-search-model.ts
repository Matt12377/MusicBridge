const SMART_PLAYLIST_QUERY_HINT_RE =
  /金曲|代表作|经典|經典|精选|精選|热歌|熱歌|热门|熱門|歌单|歌單|试音|試音|发烧|發燒|合集|必听|必聽|深夜|微醺|慵懒|慵懶|雨夜|放松|放鬆|解压|解壓|睡眠|运动|運動|跑步|开车|開車|咖啡|学习|學習|年代|\b(?:dsd|hi-?res|24bit|flac|live|unplugged|top\s*\d+|best\s*of|hits|playlist)\b|(?:19\d{2}|20\d{2}|\d{2})年|国语|國語|粤语|粵語|港乐|港樂|日语|日語|韩语|韓語|欧美|歐美|纯音乐|純音樂|古典|爵士|摇滚|搖滾|民谣|民謠|蓝调|藍調|电子|電子|新世纪|交响|钢琴|小提琴|原声|配乐|嘻哈|说唱/iu

export function looksLikeSmartPlaylistQuery(query: string): boolean {
  const q = query.trim()
  if (q.length < 2 || q.length > 240) return false
  return SMART_PLAYLIST_QUERY_HINT_RE.test(q)
}

/** 下拉只保存展示身份；来源权限和播放资格继续由原业务入口判断。 */
export interface SidebarSearchSuggestion {
  key: string
  kind: 'artist' | 'album' | 'track' | 'keyword'
  source: 'local' | 'netease' | 'roon'
  title: string
  subtitle: string
  artworkUrl?: string
  artworkReference?: string
}

export type SidebarSearchKeyAction =
  | { type: 'none' }
  | { type: 'close' }
  | { type: 'highlight'; index: number }
  | { type: 'select'; index: number }
  | { type: 'submit' }

export function sidebarSearchKeyAction(input: {
  key: string; composing: boolean; open: boolean; highlighted: number; count: number; query: string
}): SidebarSearchKeyAction {
  if (input.composing) return { type: 'none' }
  if (input.key === 'Escape') return { type: 'close' }
  if (!input.query.trim()) return { type: 'none' }
  // 最后一项是“查看全部”，无命中时仍可直接提交完整搜索。
  const count = input.count + 1
  if (input.key === 'ArrowDown') return { type: 'highlight', index: input.open ? (input.highlighted + 1 + count) % count : 0 }
  if (input.key === 'ArrowUp') return { type: 'highlight', index: input.open ? (input.highlighted - 1 + count) % count : count - 1 }
  if (input.key === 'Enter') return input.open && input.highlighted >= 0 && input.highlighted < input.count
    ? { type: 'select', index: input.highlighted } : { type: 'submit' }
  return { type: 'none' }
}
