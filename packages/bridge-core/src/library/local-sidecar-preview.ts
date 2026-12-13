import { lstat } from 'node:fs/promises'
import path from 'node:path'
import * as dto from '@music-bridge/contracts'
import { withReadonlySourcePublicationClaims, type RootCapability } from '../recording/source-files.js'
import { parseLocalPlaybackLrc } from './local-timed-lyrics.js'

/** 只读同目录的同步歌词。调用者已核实曲目及发行，读前和返回前都要核对两个文件的身份。 */
export async function readLocalSidecarPreview(root: RootCapability, relative: string, signature: string, signal: AbortSignal): Promise<string | undefined> {
    const dot = relative.lastIndexOf('.')
    if (dot <= relative.lastIndexOf('/')) return
    const sidecar = relative.slice(0, dot) + '.lrc'
    signal.throwIfAborted()
    try {
      const info = await lstat(path.join(root.path, sidecar), { bigint: true })
      if (!info.isFile() || info.isSymbolicLink() || info.size > BigInt(dto.LOCAL_LYRICS_LIMITS.bodyBytes)) return
    } catch { return }
    let text: string | undefined
    await withReadonlySourcePublicationClaims([{root, relative, expectedSignature: signature}], signal, async verify => {
      await withReadonlySourcePublicationClaims([{root, relative: sidecar}], signal, async (verifyLrc, held) => {
        const handle = held[0]!.handle, size = (await handle.stat({bigint:true})).size
        if (size <= 0n || size > BigInt(dto.LOCAL_LYRICS_LIMITS.bodyBytes)) return
        const raw = Buffer.alloc(Number(size))
        for (let pos = 0; pos < raw.length;) {
          signal.throwIfAborted()
          const { bytesRead } = await handle.read(raw, pos, raw.length - pos, pos)
          if (!bytesRead) throw new Error('歌词文件读取不完整。')
          pos += bytesRead
        }
        await verifyLrc()
        const lyrics = parseLocalPlaybackLrc(raw)
        if (lyrics.status !== 'ready') return
        const body = lyrics.lines.map(line => {
          const time = Math.floor(line.startMs / 1000)
          return '[' + String(Math.floor(time / 60)).padStart(2, '0') + ':' + String(time % 60).padStart(2, '0') + '] ' + line.text
        }).join('\n')
        if (body && dto.isLocalLyricsSafeText(body, dto.LOCAL_LYRICS_LIMITS.bodyBytes, true)) text = body
      })
      await verify()
    })
    signal.throwIfAborted()
    return text
}
