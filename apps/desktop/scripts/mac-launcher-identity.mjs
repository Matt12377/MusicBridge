import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, readFile, readdir, realpath } from 'node:fs/promises'
import path from 'node:path'

// Apple TN3178 / TN3179：macOS 本地网络权限还会使用主可执行文件的 LC_UUID。
// 构建目前只支持 arm64。严格按加载命令定位，保留其余字节，随后由打包流程签名。
function uuidOffset(bytes) {
  if (bytes.length < 32 || bytes.readUInt32LE(0) !== 0xfeedfacf || bytes.readUInt32LE(4) !== 0x0100000c) {
    throw new Error('启动程序不是受支持的 arm64 Mach-O 文件。')
  }
  const end = 32 + bytes.readUInt32LE(20)
  const count = bytes.readUInt32LE(16)
  let offset = 32
  let uuid
  for (let i = 0; i < count; i++) {
    if (end > bytes.length || offset + 8 > end) throw new Error('启动程序的加载命令截断。')
    const command = bytes.readUInt32LE(offset)
    const size = bytes.readUInt32LE(offset + 4)
    if (size < 8 || size % 8 !== 0 || offset + size > end) throw new Error('启动程序的加载命令长度无效。')
    if (command === 0x1b) {
      if (size !== 24 || uuid !== undefined) throw new Error('启动程序的构建 UUID 命令无效。')
      uuid = offset + 8
    }
    offset += size
  }
  if (offset !== end || uuid === undefined) throw new Error('启动程序缺少唯一的构建 UUID。')
  return uuid
}

async function personalizeLauncher(target, template, identity) {
  const original = await readFile(template)
  const start = uuidOffset(original)
  const upstream = original.subarray(start, start + 16)
  const uuid = createHash('sha256').update(identity).update('\0').update(upstream).digest().subarray(0, 16)
  uuid[6] = (uuid[6] & 0x0f) | 0x80
  uuid[8] = (uuid[8] & 0x3f) | 0x80

  if (await realpath(target) !== target) throw new Error('启动程序路径含符号链接。')
  const file = await open(target, constants.O_RDWR | constants.O_NOFOLLOW)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('启动程序不是独立的构建副本。')
    const bytes = await file.readFile()
    const offset = uuidOffset(bytes)
    const current = bytes.subarray(offset, offset + 16)
    if (current.equals(uuid)) return
    if (!current.equals(upstream)) throw new Error('打包后的启动程序与 Electron 模板不一致。')
    const { bytesWritten } = await file.write(uuid, 0, uuid.length, offset)
    if (bytesWritten !== uuid.length) throw new Error('启动程序的构建 UUID 写入不完整。')
  } finally {
    await file.close()
  }
}

export async function personalizeMousaLaunchers(contents, appDirectory, product, bundleId) {
  const original = path.join(appDirectory, 'node_modules/electron/dist/Electron.app/Contents')
  await personalizeLauncher(path.join(contents, 'MacOS', product), path.join(original, 'MacOS/Electron'), bundleId)
  const helpers = await readdir(path.join(contents, 'Frameworks'), { withFileTypes: true })
  for (const entry of helpers) {
    if (!entry.isDirectory() || !entry.name.startsWith(product + ' Helper') || !entry.name.endsWith('.app')) continue
    const suffix = entry.name.slice(product.length, -4)
    const helper = (base, name) => path.join(base, 'Frameworks', name + '.app', 'Contents/MacOS', name)
    await personalizeLauncher(helper(contents, product + suffix), helper(original, 'Electron' + suffix), bundleId + suffix)
  }
}
