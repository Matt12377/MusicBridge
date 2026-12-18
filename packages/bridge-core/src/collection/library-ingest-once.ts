import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isCollectionId, type LibraryRoot, type ScanJobRecord } from '@music-bridge/contracts';
import { offerIngestOrder, validAlbumPath } from './ingest-priority.js';

const categories = new Set(['华语', '欧美', '日韩', '古典', '爵士', '纯音乐']);
const base = '/Volumes/RoonMusic-4/RoonMusic';
const stem = 'library-ingest-v1';
interface CategoryRequest { version: 1; id: string; categories: string[] }
interface AlbumTarget { category: string; album: string }
interface AlbumRequest { version: 2; id: string; targets: AlbumTarget[] }
type Request = CategoryRequest | AlbumRequest;
interface IndexState { ownerHighWater: number; indexHighWater: number; albumCountMismatches: number }
interface IngestOwner {
  signal: AbortSignal;
  datasetId?: string;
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
    || (before.mode & 0o7777) !== 0o600 || !before.size || before.size > 4096) return null;
  const parent = await lstat(directory);
  if (!parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o022) || await realpath(directory) !== directory) return null;
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const buffer = Buffer.alloc(4097);
    const { bytesRead } = await fd.read(buffer, 0, buffer.length, 0);
    const actual = await fd.stat();
    if (!actual.isFile() || actual.dev !== before.dev || actual.ino !== before.ino || actual.nlink !== 1
      || actual.ctimeMs !== before.ctimeMs || actual.mode !== before.mode || actual.uid !== uid
      || bytesRead !== before.size || bytesRead !== actual.size) return null;
    const value: unknown = JSON.parse(buffer.toString('utf8', 0, bytesRead));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const keys = Object.keys(value).sort().join(',');
    if (keys === 'categories,id,version') {
      if (before.size > 1024) return null;
      const request = value as CategoryRequest;
      if (request.version !== 1 || !isCollectionId(request.id) || !Array.isArray(request.categories)
        || !request.categories.length || request.categories.length > categories.size
        || request.categories.some(name => !categories.has(name)) || new Set(request.categories).size !== request.categories.length) return null;
      return request;
    }
    if (keys === 'id,targets,version') {
      const request = value as AlbumRequest;
      if (request.version !== 2 || !isCollectionId(request.id) || !Array.isArray(request.targets)
        || !request.targets.length || request.targets.length > 32) return null;
      const seen = new Set<string>();
      for (const item of request.targets) {
        if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).sort().join(',') !== 'album,category') return null;
        if (!categories.has(item.category) || !validAlbumPath(item.album)) return null;
        const k = item.category + '\0' + item.album;
        if (seen.has(k)) return null;
        seen.add(k);
      }
      return request;
    }
    return null;
  } finally { await fd.close(); }
}

// 即使回执文件被移走，同一请求在原账本中仍只关联同一类别或单专辑的那一轮扫描。
function commandFor(request: CategoryRequest, category: string): string {
  const hash = createHash('sha256').update([stem, request.id, category].join('\0')).digest('hex');
  return [hash.slice(0, 8), hash.slice(8, 12), '4' + hash.slice(13, 16), 'a' + hash.slice(17, 20), hash.slice(20, 32)].join('-');
}
function albumCommandFor(request: AlbumRequest, target: AlbumTarget): string {
  const hash = createHash('sha256').update([stem, 'v2', request.id, target.category, target.album].join('\0')).digest('hex');
  return ['1a9e57aa', hash.slice(8, 12), '4' + hash.slice(13, 16), 'a' + hash.slice(17, 20), hash.slice(20, 32)].join('-');
}

/** 仅接受类别名。权限、根修订、播放让行、暂停恢复以及扫描提交一律仍由正式 Owner 决定。 */
export async function runIngestOnce(directory: string, owner: IngestOwner, pollMs = 2000): Promise<void> {
  const request = await readRequest(directory).catch(() => null);
  if (!request || owner.signal.aborted) return;
  const output = path.join(directory, stem + '.' + request.id + '.status.json');
  const results: { category: string; album?: string; phase: ScanJobRecord['phase']; visited: string; accepted: string; rejected: string }[] = [];
  const report = (state: string, code?: string, index?: IndexState) => JSON.stringify({
    version: request.version, id: request.id, state, code, updatedAt: new Date().toISOString(), results, index,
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
    const uniqueCategories = request.version === 1
      ? request.categories
      : [...new Set(request.targets.map(t => t.category))];
    for (const name of uniqueCategories) {
      const root = await owner.resolveRoot(path.join(base, name));
      if (!root || root.role !== 'library' || [...roots.values()].some(value => value.id === root.id)) return await publish('failed', code);
      roots.set(name, root);
    }
    const plan: Array<{ category: string; album?: string; root: Readonly<LibraryRoot>; commandId: string }> = request.version === 1
      ? request.categories.map(category => ({ category, root: roots.get(category)!, commandId: commandFor(request, category) }))
      : request.targets.map(target => ({ category: target.category, album: target.album, root: roots.get(target.category)!, commandId: albumCommandFor(request, target) }));
    for (const step of plan) {
      await waitForIdle();
      code = 'SCAN_START_FAILED';
      if (step.album) {
        if (!owner.datasetId || !isCollectionId(owner.datasetId)) return await publish('failed', code);
        const granted = await offerIngestOrder(directory, {
          commandId: step.commandId,
          datasetId: owner.datasetId,
          libraryRootId: step.root.id,
          sourceRootId: step.root.sourceRootId,
          rootRevision: step.root.revision,
          rootPath: path.join(base, step.category),
        }, step.album, 'album-only').catch(err => (err as NodeJS.ErrnoException)?.code === 'EEXIST');
        if (!granted) return await publish('failed', code);
      }
      const jobId = await owner.start(step.commandId, step.root);
      code = 'SCAN_OBSERVATION_FAILED';
      const current = results.length;
      for (;;) {
        owner.signal.throwIfAborted();
        const job = owner.get(jobId);
        if (job.jobId !== jobId || job.libraryRootId !== step.root.id || job.sourceRootId !== step.root.sourceRootId
          || job.rootRevision !== step.root.revision) return await publish('failed', 'ROOT_CHANGED');
        const { visited, accepted, rejected } = job.progress;
        results[current] = { category: step.category, ...(step.album ? { album: step.album } : {}), phase: job.phase, visited, accepted, rejected };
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
