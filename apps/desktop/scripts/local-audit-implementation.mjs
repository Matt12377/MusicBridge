import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

const LOCAL_AUDIT_CONTRACT_FILES = new Set([
  'audio-quality.ts',
  'command-outbox.ts',
  'errors.ts',
]);
const isLocalAuditContractFile = (name) =>
  LOCAL_AUDIT_CONTRACT_FILES.has(name)
  || name.startsWith('local-')
  || name.startsWith('collection')
  || name.startsWith('library');

/**
 * 仅对参与本地曲库 SQLite 启动核验与缓存恢复的合同和实现计算版本指纹。
 * 修改网易云、移动端服务、Roon、runtime 接线或界面等无关域时不再误伤启动核验缓存。
 */
export async function captureLocalAuditImplementation(root, includePresentation = false) {
  // 只排除独立封面队列与前台绘制。核验、恢复、资源归属和数据库读写仍参与版本计算。
  const presentation = new Set(['artwork-background.ts', 'artwork-background-queue.ts',
    'artwork-background-candidates.ts', 'artwork-reply.ts']);
  const digest = createHash('sha256');
  async function visit(relative, filter) {
    const file = path.join(root, relative), info = await lstat(file);
    if (info.isSymbolicLink()) throw new Error('核验实现输入不能是链接。');
    if (info.isDirectory()) {
      for (const name of (await readdir(file)).sort()) {
        if (filter && !filter(name)) continue;
        if (!includePresentation && relative === 'packages/bridge-core/src/collection/local-album-browser'
          && presentation.has(name)) continue;
        await visit(relative + '/' + name);
      }
    } else if (info.isFile()) {
      const bytes = await readFile(file);
      digest.update(relative + '\0' + bytes.length + '\0').update(bytes);
    } else throw new Error('核验实现输入必须是普通文件。');
  }
  await visit('packages/contracts/src', isLocalAuditContractFile);
  await visit('packages/bridge-core/src/collection');
  await visit('packages/bridge-core/src/library');
  await visit('packages/bridge-core/src/shared');
  await visit('packages/bridge-core/src/stream/local-source-fence.ts');
  await visit('packages/bridge-core/src/application/local-source-facts.ts');
  return digest.digest('hex');
}
