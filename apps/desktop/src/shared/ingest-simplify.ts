import { Converter } from 'opencc-js/t2cn'

let hongKong: ReturnType<typeof Converter> | undefined
let taiwan: ReturnType<typeof Converter> | undefined

/** 只供明确选中的华语元数据使用，其他语种和日、韩文混写原样保留。 */
export function simplify(text: string): string {
  if (!/\p{Script=Han}/u.test(text) || /[\p{Script=Kana}\p{Script=Hiragana}\p{Script=Hangul}]/u.test(text)) return text
  hongKong ??= Converter({ from: 'hk', to: 'cn' })
  taiwan ??= Converter({ from: 'tw', to: 'cn' })
  // OpenCC 保留了台湾人称「妳」。按入库规范在常见词组内归一。
  return taiwan(hongKong(text)).replace(/爱妳/gu, '爱你')
}
