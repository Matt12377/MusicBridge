import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRustResourceManifest, validateRustNativeDirectory } from '../apps/desktop/scripts/rust-native-package.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (process.platform !== 'darwin' || process.arch !== 'arm64') {
  throw new Error('此 Rust 原生打包脚本只支持 darwin-arm64。');
}

const manifestPath = path.join(root, 'native/rust-core/Cargo.toml');
const targetDir = process.env.CARGO_TARGET_DIR || '/Volumes/LifeWeave/Developer/CommandLine/musicbridge-rust-core/release-target';
const cargoHome = process.env.CARGO_HOME || '/Volumes/LifeWeave/Developer/CommandLine/Caches/Cargo';
mkdirSync(targetDir, { recursive: true, mode: 0o700 });
mkdirSync(cargoHome, { recursive: true, mode: 0o700 });

function run(command, args, extraEnv = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, CARGO_TARGET_DIR: targetDir, CARGO_HOME: cargoHome, ...extraEnv },
  });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} 失败:\n${result.stdout ?? ''}\n${result.stderr ?? ''}`);
  }
  return result.stdout;
}

run('cargo', ['build', '--manifest-path', manifestPath, '--locked', '--release']);

const builtBinary = path.join(targetDir, 'release/musicbridge-rust-core');
const outRoot = path.join(root, 'apps/desktop/native/rust-core/darwin-arm64');
const binDir = path.join(outRoot, 'bin');
const outBinary = path.join(binDir, 'musicbridge-rust-core');

rmSync(outRoot, { recursive: true, force: true });
mkdirSync(binDir, { recursive: true, mode: 0o755 });
copyFileSync(builtBinary, outBinary);
chmodSync(outBinary, 0o755);

// Ad-hoc sign to match rust-native-package.mjs exact verification policy
run('/usr/bin/codesign', ['--force', '--sign', '-', outBinary]);

const sourceCommit = run('git', ['rev-parse', 'HEAD']).trim();
function collectFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const abs = path.join(dir, entry.name);
    return entry.isDirectory() ? collectFiles(abs) : [abs];
  });
}
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const rustFiles = collectFiles(path.join(root, 'native/rust-core')).sort();
const sourceSha256 = sha(rustFiles.map((f) => `${path.relative(root, f)}\0${sha(readFileSync(f))}\n`).join(''));

const manifest = await createRustResourceManifest({
  binaryPath: outBinary,
  sourceCommit,
  sourceSha256,
});
const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
const manifestOutPath = path.join(outRoot, 'manifest.json');
writeFileSync(manifestOutPath, manifestBytes, { mode: 0o644 });

const expectedManifestSha256 = sha(manifestBytes);
const verified = await validateRustNativeDirectory({
  directory: outRoot,
  expectedManifestSha256,
});
console.log(`RUST_NATIVE_PACKAGE=OK manifestSha256=${verified.manifestSha256} binarySha256=${verified.binarySha256} cdHash=${verified.cdHash}`);
