import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isCollectionId, type LibraryRoot, type ScanJobRecord } from '@music-bridge/contracts';

const categories = new Set(['华语', '欧美', '日韩', '古典', '爵士', '纯音乐']);
const base = '/Volumes/RoonMusic-4/RoonMusic';
const stem = 'library-ingest-v1';
interface Request { version: 1; id: string; categories: string[] }
interface IndexState { ownerHighWater: number; indexHighWater: number; albumCountMismatches: number }
interface IngestOwner {
  signal: AbortSignal;
  idle(): boolean;
  resolveRoot(expectedPath: string): Promise<Readonly<LibraryRoot> | null>;
  start(commandId: string, root: Readonly<LibraryRoot>): Promise<string>;
  get(jobId: string): ScanJobRecord;
  mayAutoResume(jobId: string): boolean;
  index(): Promise<IndexState | null>;
}

/** 仅正式 Mac 的原 Owner 可调用。没有请求时只检查文件一次，无监听、端口或常驻任务。 */
export function isProductionIngestOwner(directory: string): boolean {
  return process.platform === 'darwin' && process.execPath.startsWith('/Applications/Mousa.app/Contents/')
    && directory === path.join(homedir(), 'Library', 'Application Support', 'Mousa', 'data');
}

async function readRequest(directory: string): Promise<Request | null> {
  const file = path.join(directory, stem + '.request.json'), uid = process.getuid?.();
  const before = await lstat(file);
  if (uid === undefined || !before.isFile() || before.uid !== uid || before.nlink !== 1
    || (before.mode & 0o7777) !== 0o600 || !before.size || before.size > 1024) return null;
  const parent = await lstat(directory);
  if (!parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o022) || await realpath(directory) !== directory) return null;
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const buffer = Buffer.alloc(1025);
    const { bytesRead } = await fd.read(buffer, 0, buffer.length, 0);
    const actual = await fd.stat();
    if (!actual.isFile() || actual.dev !== before.dev || actual.ino !== before.ino || actual.nlink !== 1
      || actual.ctimeMs !== before.ctimeMs || actual.mode !== before.mode || actual.uid !== uid
      || bytesRead !== before.size || bytesRead !== actual.size) return null;
    const value: unknown = JSON.parse(buffer.toString('utf8', 0, bytesRead));
    if (!value || typeof value !== 'object' || Object.keys(value).sort().join(',') !== 'categories,id,version') return null;
    const request = value as Request;
    if (request.version !== 1 || !isCollectionId(request.id) || !Array.isArray(request.categories)
      || !request.categories.length || request.categories.length > categories.size
      || request.categories.some(name => !categories.has(name)) || new Set(request.categories).size !== request.categories.length) return null;
    return request;
  } finally { await fd.close(); }
}

// 即使回执文件被移走，同一请求在原账本中仍只关联同一类别的那一轮扫描。
function commandFor(request: Request, category: string): string {
  const hash = createHash('sha256').update([stem, request.id, category].join('\0')).digest('hex');
  return [hash.slice(0, 8), hash.slice(8, 12), '4' + hash.slice(13, 16), 'a' + hash.slice(17, 20), hash.slice(20, 32)].join('-');
}

/** 仅接受类别名。权限、根修订、播放让行、暂停恢复以及扫描提交一律仍由正式 Owner 决定。 */
export async function runIngestOnce(directory: string, owner: IngestOwner, pollMs = 2000): Promise<void> {
  const request = await readRequest(directory).catch(() => null);
  if (!request || owner.signal.aborted) return;
  const output = path.join(directory, stem + '.' + request.id + '.status.json');
  const results: { category: string; phase: ScanJobRecord['phase']; visited: string; accepted: string; rejected: string }[] = [];
  const report = (state: string, code?: string, index?: IndexState) => JSON.stringify({
    version: 1, id: request.id, state, code, updatedAt: new Date().toISOString(), results, index,
  }) + '\n';
  try { await writeFile(output, report('waiting'), { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return;
    throw error;
  }
  let last = '';
  async function publish(state: string, code?: string, index?: IndexState): Promise<void> {
    const key = JSON.stringify([state, code, results, index]);
    if (key === last) return;
    const tmp = output + '.' + randomUUID();
    await writeFile(tmp, report(state, code, index), { flag: 'wx', mode: 0o600 });
    await rename(tmp, output);
    last = key;
  }
  const expiry = performance.now() + 24 * 3600_000;
  const tick = async () => {
    if (performance.now() >= expiry) throw new Error('扫描观察已超时。');
    await delay(pollMs, undefined, { signal: owner.signal });
  };
  const waitForIdle = async () => {
    owner.signal.throwIfAborted();
    while (!owner.idle()) await tick();
  };
  let code = 'OWNER_UNAVAILABLE';
  try {
    await waitForIdle();
    // 先验证整批根身份，离线或有歧义时不启动部分批次。
    const roots = new Map<string, Readonly<LibraryRoot>>();
    code = 'ROOT_UNAVAILABLE';
    for (const name of request.categories) {
      const root = await owner.resolveRoot(path.join(base, name));
      if (!root || root.role !== 'library' || [...roots.values()].some(value => value.id === root.id)) return await publish('failed', code);
      roots.set(name, root);
    }
    for (const [category, root] of roots) {
      await waitForIdle();
      code = 'SCAN_START_FAILED';
      const jobId = await owner.start(commandFor(request, category), root);
      code = 'SCAN_OBSERVATION_FAILED';
      const current = results.length;
      for (;;) {
        owner.signal.throwIfAborted();
        const job = owner.get(jobId);
        if (job.jobId !== jobId || job.libraryRootId !== root.id || job.sourceRootId !== root.sourceRootId
          || job.rootRevision !== root.revision) return await publish('failed', 'ROOT_CHANGED');
        const { visited, accepted, rejected } = job.progress;
        results[current] = { category, phase: job.phase, visited, accepted, rejected };
        if (job.phase === 'failed' || job.phase === 'cancelled' || (job.phase === 'paused' && !owner.mayAutoResume(jobId)))
          return await publish('failed', job.failureCode ?? (job.phase === 'paused' ? 'MANUAL_PAUSE' : 'SCAN_STOPPED'));
        await publish('scanning');
        if (job.phase === 'completed') break;
        await tick();
      }
    }
    code = 'INDEX_NOT_CURRENT';
    await publish('indexing');
    for (let attempt = 0; attempt < 10; attempt++) {
      await waitForIdle();
      const index = await owner.index();
      // 刷新结束会立即唤醒已让行的后台补读。收据只凭同一水位，不能再等待下一个空闲窗口。
      if (index && index.indexHighWater === index.ownerHighWater) {
        if (index.albumCountMismatches) return await publish('failed', 'ALBUM_COUNTS', index);
        return await publish('completed', undefined, index);
      }
      await tick();
    }
    await publish('failed', code);
  } catch {
    await publish('failed', owner.signal.aborted ? 'OWNER_CLOSED' : performance.now() >= expiry ? 'TIMEOUT' : code);
  }
}
