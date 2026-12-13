import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { after, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import threads, { type WorkerOptions } from 'node:worker_threads';
import { isFixturePath } from '../../../../scripts/ci/test-storage-paths.mjs';
import { createMobilePlaybackHistoryOwnerStore } from '../../../../packages/bridge-core/src/mobile/playback-history-owner-store.js';
import type { MobileSealedState } from '../../../../packages/bridge-core/src/mobile/types.js';

// 使用真实历史库的提交协议。每个用例独立存放合成密文，不碰正式配对和播放历史。
export function fixtureHistory(t: TestContext, datasetId: string) {
  assert.ok(isFixturePath(process.env.TMPDIR, '/Volumes/LifeWeave/'));
  const directory = mkdtempSync(path.join(process.env.TMPDIR!, 'playback-history-'));
  const owner = createMobilePlaybackHistoryOwnerStore({ directory, datasetId });
  t.after(() => owner.close());
  return {
    dispatch: owner.dispatch,
    seed(state: Extract<MobileSealedState, { kind: 'sealed' }>) {
      const dir = path.join(directory, 'mobile-devices');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(path.join(dir, 'playback-state.v1.sealed.json'), JSON.stringify({
        schema: 'musicbridge.mobile-sealed-state.v1', datasetId, revision: state.revision, commitId: state.commitId,
        sha256: createHash('sha256').update(state.sealed).digest('hex'), sealed: Buffer.from(state.sealed).toString('base64'),
      }), { flag: 'wx', mode: 0o600 });
    },
  };
}

// 源码运行时没有同目录的 JS 入口。只替换路径，核验产物及真实 Worker 的自然退出。
export function bindPlaybackTestWorker() {
  const entry = process.env.MUSIC_BRIDGE_PLAYBACK_CODEC_TEST_ENTRY;
  assert.ok(isFixturePath(entry, '/Volumes/LifeWeave/'));
  assert.equal(createHash('sha256').update(readFileSync(entry!)).digest('hex'), process.env.MB_MAC69_CODEC_ENTRY_SHA256);
  const original = threads.Worker;
  const active = new Set<threads.Worker>();
  const mutable = threads as unknown as { Worker: typeof original };
  mutable.Worker = class extends original {
    constructor(file: string | URL, options?: WorkerOptions) {
      const codec = file instanceof URL && file.pathname.endsWith('/src/main/mobile-playback-state-worker-entry.js');
      super(codec ? pathToFileURL(entry!) : file, options);
      if (codec) { active.add(this); this.once('exit', () => active.delete(this)); }
    }
  };
  syncBuiltinESMExports();
  after(() => { mutable.Worker = original; syncBuiltinESMExports(); assert.equal(active.size, 0); });
}
