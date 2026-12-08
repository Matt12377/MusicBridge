import { TextDecoder } from 'node:util';

const gb18030Decoder = new TextDecoder('gb18030', { fatal: true });
const big5Decoder = new TextDecoder('big5', { fatal: true });

// 典型 Latin1 误读 GBK/Big5/UTF-8 特征（如 Âþ²½ÈËÉúÂ· -> 漫步人生路、¶ÀÉÏÎ÷Â¥ -> 独上西楼）
const LATIN1_MOJIBAKE_CHAR_RE = /[\u00a1-\u00ff]/u;
const CJK_RE = /[\u4e00-\u9fff]/gu;
const VALID_EUROPEAN_WORD_RE = /^[A-Za-z0-9\s\-'.,!?()[\]&/éèêëàâäçîïôöùûüñáíóúýÉÈÊËÀÂÄÇÎÏÔÖÙÛÜÑÁÍÓÚÝ]+$/u;

export interface MojibakeRepairResult {
  repaired: string;
  encoding: 'gb18030' | 'big5' | 'utf8';
  confidence: number;
}

/**
 * 判断一段文本是否可由 Latin-1 字节流确定性无损还原为 GB18030 / Big5 / UTF-8 中文。
 * 严格避免把正常法语/西语/德语词（如 Café、Amélie）误判为中文乱码。
 */
export function repairMojibake(input: string | undefined | null): MojibakeRepairResult | null {
  if (!input || input.length < 2) return null;
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (!LATIN1_MOJIBAKE_CHAR_RE.test(trimmed)) return null;

  // 若整段文本已经包含大量正常汉字且高位拉丁字符极少，不随意改写
  const existingCjk = (trimmed.match(CJK_RE) ?? []).length;
  const highLatinChars = [...trimmed].filter(ch => {
    const code = ch.charCodeAt(0);
    return code >= 0x80 && code <= 0xff;
  });
  if (highLatinChars.length < 2) return null;
  if (existingCjk >= highLatinChars.length * 2) return null;

  // 全串字符码点必须在 Latin-1 范围内才能无损提取原始单字节序列
  const bytes = new Uint8Array(trimmed.length);
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code > 0xff) return null;
    bytes[i] = code;
  }

  // 1. 优先尝试 UTF-8 误读（如 UTF-8 字节按 Latin-1 读成 æ\xbc\xab）
  try {
    const utf8 = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const cjkCount = (utf8.match(CJK_RE) ?? []).length;
    if (cjkCount >= 1 && utf8 !== trimmed && !/[\ufffd\u0000-\u001f]/u.test(utf8)) {
      return { repaired: utf8.trim(), encoding: 'utf8', confidence: 0.99 };
    }
  } catch {
    // 非 UTF-8 误读，继续尝试 GB18030
  }

  // 2. 尝试 GB18030（覆盖绝大多数华语老 MP3 / WAV ID3v1 乱码）
  try {
    const gb = gb18030Decoder.decode(bytes);
    const cjkCount = (gb.match(CJK_RE) ?? []).length;
    if (cjkCount >= 2 && gb !== trimmed && !/[\ufffd\u0000-\u001f]/u.test(gb)) {
      // 若原串像正常欧洲词且高字节很少，拒绝误改
      if (highLatinChars.length <= 2 && VALID_EUROPEAN_WORD_RE.test(trimmed)) {
        return null;
      }
      // 高比例高位字节成功配对出汉字（通常每 2 个高字节还原 1 个汉字）
      const pairRatio = (cjkCount * 2) / Math.max(1, highLatinChars.length);
      if (pairRatio >= 0.75) {
        return { repaired: gb.trim(), encoding: 'gb18030', confidence: 0.97 };
      }
    }
  } catch {
    // 非合法 GB18030
  }

  // 3. 尝试 Big5（老港台版 MP3/CUE）
  try {
    const big5 = big5Decoder.decode(bytes);
    const cjkCount = (big5.match(CJK_RE) ?? []).length;
    if (cjkCount >= 2 && big5 !== trimmed && !/[\ufffd\u0000-\u001f]/u.test(big5)) {
      if (highLatinChars.length <= 2 && VALID_EUROPEAN_WORD_RE.test(trimmed)) {
        return null;
      }
      const pairRatio = (cjkCount * 2) / Math.max(1, highLatinChars.length);
      if (pairRatio >= 0.75) {
        return { repaired: big5.trim(), encoding: 'big5', confidence: 0.94 };
      }
    }
  } catch {
    // 非合法 Big5
  }

  return null;
}

export function hasRepairableMojibake(input: string | undefined | null): boolean {
  return repairMojibake(input) !== null;
}
