import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { loadBundledConverter } from '../../src/recording/bundled-converter.js';

export async function bundledRecordingConverter(t: TestContext) {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    t.skip('本机没有 macOS arm64 录音转换器'); return;
  }
  const desktop = path.resolve(import.meta.dirname, '../../../../apps/desktop');
  let metadata: { manifestSha256: string | null };
  try { metadata = JSON.parse(await readFile(path.join(desktop, 'dist/main/converter-build.json'), 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    t.skip('当前副本尚未构建桌面转换器身份'); return;
  }
  if (metadata.manifestSha256 === null) { t.skip('本次桌面构建未携带原生转换器'); return; }
  return loadBundledConverter(path.join(desktop, 'native/ffmpeg/darwin-arm64'), metadata.manifestSha256);
}
