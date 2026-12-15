import type { LyricsSnapshot } from '@music-bridge/contracts';
import { emptyLyricsSnapshot } from '../netease/lyrics.js';
import type { LocalSourceFacts } from '../application/local-source-facts.js';
import { MetadataLeaseReleaseError, SourceFileError, readonlySourceCandidateMetadata, withCheckedReadonlyMetadataSource } from '../recording/source-files.js';
import { MAX_LOCAL_LRC_BYTES as MAX_BYTES, parseLocalPlaybackLrc, parsePrivateLyrics, timedLyrics } from './local-timed-lyrics.js';
export { parseLocalPlaybackLrc } from './local-timed-lyrics.js';
import { logLibraryOperation } from '../shared/library-operation-log.js';
import { getRustMediaWorkerPool, RustMediaWorkerError } from './rust-media-worker.js';
import type { MetadataEmbeddedLyricsCandidate } from './metadata-reader-types.js';
import { sourcePlaybackExpectedSignature } from '../recording/source-remount-proof.js';

const READ_MS = 2000;
const unavailable = (): LyricsSnapshot => emptyLyricsSnapshot('unavailable');
/** 只把实际同步正文投成原合同；USLT/Vorbis纯文本不会生成伪造时间戳。 */
function embeddedLyrics(items: readonly MetadataEmbeddedLyricsCandidate[]): { snapshot: LyricsSnapshot; code: string } {
  const choices = new Map<string, LyricsSnapshot>();
  for (const item of items) {
    const snapshot = item.kind !== 'sylt' ? parseLocalPlaybackLrc(Buffer.from(item.text, 'utf8'))
      : timedLyrics(item.lines.filter(line => line.text.trim()).map(line => ({ startMs: line.startMs, text: line.text.trim() })));
    if (snapshot.status === 'ready') choices.set(JSON.stringify(snapshot.lines), snapshot);
  }
  if (choices.size !== 1) return { snapshot: unavailable(), code: choices.size > 1 ? 'EMBEDDED_AMBIGUOUS' : items.length ? 'INVALID_EMBEDDED_LYRICS' : 'NO_EMBEDDED_LYRICS' };
  return { snapshot: choices.values().next().value!, code: 'READY_EMBEDDED' };
}
export type PrivateLyricsReader = {
  (trackId: string): string | null;
  confirmed?: (trackId: string) => string | null;
};

/** 专辑、播放及手机共用同一条已授权的只读链。只有音频身份核实后才查该曲目的私有歌词。 */
export async function readLocalPlaybackLyrics(facts: Readonly<LocalSourceFacts>, signal: AbortSignal, assertCurrent: () => void,
  privateLyrics?: PrivateLyricsReader, strict = false): Promise<LyricsSnapshot> {
  const started = performance.now(), observation = facts.observation, dot = facts.relative.lastIndexOf('.');
  logLibraryOperation('metadata', 'lyrics.local.read', 'start');
  if (!observation || facts.track.segment !== null || dot <= facts.relative.lastIndexOf('/')) {
    logLibraryOperation('metadata', 'lyrics.local.read', 'skipped', { code: 'UNSUPPORTED', elapsedMs: performance.now() - started });
    return unavailable();
  }
  const relative = facts.relative.slice(0, dot) + '.lrc', controller = new AbortController();
  const combined = AbortSignal.any([signal, controller.signal]), deadline = started + READ_MS;
  const timer = setTimeout(() => controller.abort(), Math.max(1, Math.ceil(deadline - performance.now()))); timer.unref?.();
  let resultCode = 'UNAVAILABLE', readBytes = 0;
  const leases = new Map<number, number>();
  // released只在真实close与原物理/命名保护释放均成功之后发出；不把FD号写入日志。
  const lease = (event: { type: 'lease-acquired' | 'lease-released'; fd: number }): void => {
    if (event.type === 'lease-acquired') { leases.set(event.fd, performance.now()); logLibraryOperation('metadata', 'lyrics.local.lease', 'start', { active: leases.size }); }
    else { const began = leases.get(event.fd) ?? performance.now(); leases.delete(event.fd); logLibraryOperation('metadata', 'lyrics.local.lease', 'complete', { active: leases.size, elapsedMs: performance.now() - began }); }
  };
  const check = (): void => {
    try { assertCurrent(); } catch (error) { resultCode = 'TICKET_STALE'; throw error; }
    if (signal.aborted) { resultCode = 'CANCELLED'; signal.throwIfAborted(); }
    if (controller.signal.aborted || performance.now() >= deadline) { resultCode = 'READ_DEADLINE'; throw new Error('本地歌词读取期限已到。'); }
  };
  const code = (error: unknown): string => error instanceof MetadataLeaseReleaseError ? 'QUIET_UNCONFIRMED'
    : ['TICKET_STALE','CANCELLED','READ_DEADLINE'].includes(resultCode) ? resultCode
      : error instanceof SourceFileError || error instanceof RustMediaWorkerError ? error.code : 'READ_FAILED';
  async function stage<T>(action: 'lyrics.local.audio-source' | 'lyrics.local.sidecar-stat' | 'lyrics.local.sidecar-read' | 'lyrics.local.embedded-read', work: () => Promise<T>): Promise<T> {
    const began = performance.now(); logLibraryOperation('metadata', action, 'start');
    try { const value = await work(); logLibraryOperation('metadata', action, 'complete', { elapsedMs: performance.now() - began }); return value; }
    catch (error) { logLibraryOperation('metadata', action, 'error', { code: code(error), elapsedMs: performance.now() - began }); throw error; }
  }
  try {
    check();
    // 与普通播放复用原Owner已批准的重挂载证明，仅映射dev；历史观察保持不变。
    // 通用元数据/旧录音租期不放宽，实际FD与命名位仍首末精确核验全部五字段。
    const expectedSignature = sourcePlaybackExpectedSignature(facts.sourceRoot, observation.signature);
    if (expectedSignature === undefined) throw new SourceFileError('CONTENT_CHANGED');
    const result = await stage('lyrics.local.audio-source', () => withCheckedReadonlyMetadataSource(facts.sourceRoot, facts.relative, expectedSignature, combined, async (audioFile, audioSize) => {
      async function sidecar(): Promise<LyricsSnapshot | null> {
        check(); let metadata: Awaited<ReturnType<typeof readonlySourceCandidateMetadata>>;
        try { metadata = await stage('lyrics.local.sidecar-stat', () => readonlySourceCandidateMetadata(facts.sourceRoot, relative)); }
        catch (error) {
          // 只有第一次stat确认不存在才是正常缺旁置；stat成功后的替换/消失继续按原Source错误拒绝。
          if (!(error instanceof SourceFileError) || error.code !== 'MISSING') throw error;
          check(); resultCode = 'SIDECAR_MISSING'; return null;
        }
        check();
        if (metadata.size < 1 || metadata.size > MAX_BYTES) { resultCode = 'BYTE_LIMIT'; return null; }
        const bytes = await stage('lyrics.local.sidecar-read', () => withCheckedReadonlyMetadataSource(facts.sourceRoot, relative, metadata.signature, combined, async (file, size) => {
          if (size !== metadata.size || size < 1 || size > MAX_BYTES) throw new Error('本地歌词实际大小改变。');
          const buffer = Buffer.alloc(size); let position = 0;
          while (position < size) {
            check(); const read = await file.read(buffer, position, Math.min(16 * 1024, size - position), position);
            if (read.bytesRead < 1) throw new Error('本地歌词正文未完整读出。');
            position += read.bytesRead; readBytes += read.bytesRead; check();
          }
          return buffer;
        }, check, lease));
        check(); const began = performance.now(), parsed = parseLocalPlaybackLrc(bytes); resultCode = parsed.status === 'ready' ? 'READY' : 'INVALID_LRC';
        logLibraryOperation('metadata', 'lyrics.local.parse', parsed.status === 'ready' ? 'complete' : 'skipped', { code: resultCode, count: parsed.lines.length, bytes: bytes.byteLength, elapsedMs: performance.now() - began });
        return parsed.status === 'ready' ? parsed : null;
      }
      // 人工选定的同步歌词优先于旧同名 LRC，仍在同一音频只读保护和曲目校验内。
      const locked = privateLyrics?.confirmed?.(facts.track.id);
      if (locked) {
        const saved = parsePrivateLyrics(locked);
        check();
        if (saved.status === 'ready') { resultCode = 'READY_PRIVATE'; return saved; }
      }
      const preferred = await sidecar(); if (preferred) return preferred;
      check(); logLibraryOperation('metadata', 'lyrics.local.sidecar-fallback', 'skipped', { code: resultCode });
      // 复用仍在原首末保护内的音频只读FD；Worker不接路径，不取得任何关闭权或新Source许可。
      const embedded = await stage('lyrics.local.embedded-read', () => getRustMediaWorkerPool().readEmbeddedLyrics({
        size: audioSize, deadlineAtMs: deadline,
        async read(offset, length) {
          check();
          if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 1 || length > 64 * 1024 || offset > audioSize - length) throw new RustMediaWorkerError('BUDGET_EXCEEDED');
          const buffer = Buffer.alloc(length), read = await audioFile.read(buffer, 0, length, offset);
          readBytes += read.bytesRead; check(); return buffer.subarray(0, read.bytesRead);
        },
      }, combined));
      check(); const began = performance.now(), selected = embeddedLyrics(embedded.items); resultCode = selected.code;
      logLibraryOperation('metadata', 'lyrics.local.embedded-parse', selected.snapshot.status === 'ready' ? 'complete' : 'skipped', {
        code: resultCode, count: selected.snapshot.lines.length, bytes: embedded.readEvidence.bytesRead,
        readMs: embedded.performance.readMs, parseMs: embedded.performance.parseMs, queueWaitMs: embedded.performance.queueWaitMs, elapsedMs: performance.now() - began,
      });
      if (selected.snapshot.status === 'ready') return selected.snapshot;
      check();
      const text = privateLyrics?.(facts.track.id);
      if (!text) return unavailable();
      const saved = parsePrivateLyrics(text);
      if (saved.status === 'ready') resultCode = 'READY_PRIVATE';
      return saved;
    }, check, lease));
    check(); logLibraryOperation('metadata', 'lyrics.local.read', result.status === 'ready' ? 'complete' : 'skipped', { code: resultCode, count: result.lines.length, bytes: readBytes, elapsedMs: performance.now() - started });
    return result;
  } catch (error) {
    logLibraryOperation('metadata', 'lyrics.local.read', 'error', { code: leases.size ? 'QUIET_UNCONFIRMED' : code(error), active: leases.size, bytes: readBytes, elapsedMs: performance.now() - started });
    // 句柄或原保护释放未确认时不能降为无歌词；原ticket fence继续阻挡quiet和相关事实提交。
    if (error instanceof MetadataLeaseReleaseError) throw error;
    if (leases.size) throw new MetadataLeaseReleaseError();
    if (strict) throw error;
    return unavailable();
  } finally { clearTimeout(timer); }
}

/** 不直接传递外部原文、元数据或路径，只显示已通过校验的正文。 */
export function formatTimedLyrics(snapshot: LyricsSnapshot): string | undefined {
  if (snapshot.status !== 'ready' || !snapshot.lines.length) return;
  return snapshot.lines.map(({ startMs, text }) => {
    const seconds = Math.floor(startMs / 1000);
    const fraction = startMs % 1000;
    return '[' + String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0')
      + (fraction ? '.' + String(fraction).padStart(3, '0') : '') + '] ' + text;
  }).join('\n');
}
