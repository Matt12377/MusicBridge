import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

interface AudioEngineManifest {
  schemaVersion?: number;
  binarySha256?: string;
}

function verifyPinnedBinary(binaryPath: string, manifestPath: string, requireManifest: boolean): boolean {
  try {
    const binStat = lstatSync(binaryPath);
    if (!binStat.isFile() || binStat.isSymbolicLink() || binStat.size <= 0 || binStat.size > 64 * 1024 * 1024) {
      return false;
    }
    if (!existsSync(manifestPath)) {
      return !requireManifest;
    }
    const manifestStat = lstatSync(manifestPath);
    if (!manifestStat.isFile() || manifestStat.isSymbolicLink() || manifestStat.size > 64 * 1024) {
      return false;
    }
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as AudioEngineManifest;
    if (
      typeof manifest.binarySha256 !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(manifest.binarySha256)
    ) {
      return false;
    }
    const actualSha = createHash('sha256').update(readFileSync(binaryPath)).digest('hex');
    return actualSha === manifest.binarySha256;
  } catch {
    return false;
  }
}

function looksLikePackagedResourcesPath(resourcesPath: string | undefined): boolean {
  return (
    typeof resourcesPath === 'string' &&
    resourcesPath.length > 0 &&
    resourcesPath.includes('.app/Contents/Resources')
  );
}

export function resolveDesktopAudioEngineBinaryPath(options?: {
  packaged?: boolean;
  resourcesPath?: string;
}): string | null {
  const resourcesPath = options?.resourcesPath ?? (typeof process.resourcesPath === 'string' ? process.resourcesPath : undefined);
  const isPackaged = options?.packaged ?? looksLikePackagedResourcesPath(resourcesPath);

  if (isPackaged) {
    if (!resourcesPath) return null;
    const root = path.join(resourcesPath, 'audio-engine', 'darwin-arm64');
    const binaryPath = path.join(root, 'bin', 'mousa-audio-engine');
    const manifestPath = path.join(root, 'manifest.json');
    // Strictly pinned to Contents/Resources with manifest SHA-256 verification; ZERO cwd fallback!
    return verifyPinnedBinary(binaryPath, manifestPath, true) ? binaryPath : null;
  }

  const roots: string[] = [];
  if (resourcesPath) {
    roots.push(path.join(resourcesPath, 'audio-engine', 'darwin-arm64'));
  }
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    roots.push(
      path.resolve(here, '../../native/audio-engine/darwin-arm64'),
      path.resolve(here, '../../../native/audio-engine/darwin-arm64'),
    );
  } catch { /* ignore */ }
  roots.push(
    path.resolve(process.cwd(), 'apps/desktop/native/audio-engine/darwin-arm64'),
    path.resolve(process.cwd(), 'native/audio-engine/darwin-arm64'),
  );

  for (const root of roots) {
    const binaryPath = path.join(root, 'bin', 'mousa-audio-engine');
    const manifestPath = path.join(root, 'manifest.json');
    if (existsSync(binaryPath) && verifyPinnedBinary(binaryPath, manifestPath, false)) {
      return binaryPath;
    }
  }
  return null;
}

export function resolveDesktopAcousticsEngineBinaryPath(options?: {
  packaged?: boolean;
  resourcesPath?: string;
}): string | null {
  const resourcesPath = options?.resourcesPath ?? (typeof process.resourcesPath === 'string' ? process.resourcesPath : undefined);
  const isPackaged = options?.packaged ?? looksLikePackagedResourcesPath(resourcesPath);

  if (isPackaged) {
    if (!resourcesPath) return null;
    const root = path.join(resourcesPath, 'acoustics-engine', 'darwin-arm64');
    const binaryPath = path.join(root, 'bin', 'mousa-acoustics-engine');
    const manifestPath = path.join(root, 'manifest.json');
    // Strictly pinned to Contents/Resources with manifest SHA-256 verification; ZERO cwd fallback!
    return verifyPinnedBinary(binaryPath, manifestPath, true) ? binaryPath : null;
  }

  const roots: string[] = [];
  if (resourcesPath) {
    roots.push(path.join(resourcesPath, 'acoustics-engine', 'darwin-arm64'));
  }
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    roots.push(
      path.resolve(here, '../../native/acoustics-engine/darwin-arm64'),
      path.resolve(here, '../../../native/acoustics-engine/darwin-arm64'),
    );
  } catch { /* ignore */ }
  roots.push(
    path.resolve(process.cwd(), 'apps/desktop/native/acoustics-engine/darwin-arm64'),
    path.resolve(process.cwd(), 'native/acoustics-engine/darwin-arm64'),
  );

  for (const root of roots) {
    const binaryPath = path.join(root, 'bin', 'mousa-acoustics-engine');
    const manifestPath = path.join(root, 'manifest.json');
    if (existsSync(binaryPath) && verifyPinnedBinary(binaryPath, manifestPath, false)) {
      return binaryPath;
    }
  }
  return null;
}

export function resolveDesktopAcousticWorkerBinaryPath(options?: {
  packaged?: boolean;
  resourcesPath?: string;
}): string | null {
  const resourcesPath = options?.resourcesPath ?? (typeof process.resourcesPath === 'string' ? process.resourcesPath : undefined);
  const isPackaged = options?.packaged ?? looksLikePackagedResourcesPath(resourcesPath);

  if (isPackaged) {
    if (!resourcesPath) return null;
    const root = path.join(resourcesPath, 'acoustic-worker', 'darwin-arm64');
    const binaryPath = path.join(root, 'bin', 'mousa-acoustic-worker');
    const manifestPath = path.join(root, 'manifest.json');
    return verifyPinnedBinary(binaryPath, manifestPath, true) ? binaryPath : null;
  }

  const roots: string[] = [];
  if (resourcesPath) {
    roots.push(path.join(resourcesPath, 'acoustic-worker', 'darwin-arm64'));
  }
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    roots.push(
      path.resolve(here, '../../native/acoustic-worker/darwin-arm64'),
      path.resolve(here, '../../../native/acoustic-worker/darwin-arm64'),
    );
  } catch { /* ignore */ }
  roots.push(
    path.resolve(process.cwd(), 'apps/desktop/native/acoustic-worker/darwin-arm64'),
    path.resolve(process.cwd(), 'native/acoustic-worker/darwin-arm64'),
  );

  for (const root of roots) {
    const binaryPath = path.join(root, 'bin', 'mousa-acoustic-worker');
    const manifestPath = path.join(root, 'manifest.json');
    if (existsSync(binaryPath) && verifyPinnedBinary(binaryPath, manifestPath, false)) {
      return binaryPath;
    }
  }
  return null;
}

export function resolveDesktopCueFfmpegPath(options?: {
  packaged?: boolean;
  resourcesPath?: string;
}): string | null {
  const resourcesPath = options?.resourcesPath ?? (typeof process.resourcesPath === 'string' ? process.resourcesPath : undefined);
  const isPackaged = options?.packaged ?? looksLikePackagedResourcesPath(resourcesPath);

  if (isPackaged) {
    if (!resourcesPath) return null;
    const ffmpegPath = path.join(resourcesPath, 'cue-ffmpeg', 'darwin-arm64', 'bin', 'ffmpeg');
    try {
      const st = lstatSync(ffmpegPath);
      return st.isFile() && !st.isSymbolicLink() ? ffmpegPath : null;
    } catch {
      return null;
    }
  }

  const candidates: string[] = [];
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, 'cue-ffmpeg', 'darwin-arm64', 'bin', 'ffmpeg'));
  }
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(
      path.resolve(here, '../../native/cue-ffmpeg/darwin-arm64/bin/ffmpeg'),
      path.resolve(here, '../../../native/cue-ffmpeg/darwin-arm64/bin/ffmpeg'),
    );
  } catch { /* ignore */ }
  candidates.push(
    path.resolve(process.cwd(), 'apps/desktop/native/cue-ffmpeg/darwin-arm64/bin/ffmpeg'),
    path.resolve(process.cwd(), 'native/cue-ffmpeg/darwin-arm64/bin/ffmpeg'),
    '/Applications/Mousa.app/Contents/Resources/cue-ffmpeg/darwin-arm64/bin/ffmpeg',
  );
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function resolveDesktopKaraokeEngineBinaryPath(options?: {
  packaged?: boolean;
  resourcesPath?: string;
}): string | null {
  const resourcesPath = options?.resourcesPath ?? (typeof process.resourcesPath === 'string' ? process.resourcesPath : undefined);
  const isPackaged = options?.packaged ?? looksLikePackagedResourcesPath(resourcesPath);

  if (isPackaged) {
    if (!resourcesPath) return null;
    const root = path.join(resourcesPath, 'karaoke-engine', 'darwin-arm64');
    const binaryPath = path.join(root, 'bin', 'mousa-karaoke-engine');
    const manifestPath = path.join(root, 'manifest.json');
    return verifyPinnedBinary(binaryPath, manifestPath, true) ? binaryPath : null;
  }

  const roots: string[] = [];
  if (resourcesPath) {
    roots.push(path.join(resourcesPath, 'karaoke-engine', 'darwin-arm64'));
  }
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    roots.push(
      path.resolve(here, '../../native/karaoke-engine/darwin-arm64'),
      path.resolve(here, '../../../native/karaoke-engine/darwin-arm64'),
    );
  } catch { /* ignore */ }
  roots.push(
    path.resolve(process.cwd(), 'apps/desktop/native/karaoke-engine/darwin-arm64'),
    path.resolve(process.cwd(), 'native/karaoke-engine/darwin-arm64'),
  );

  for (const root of roots) {
    const binaryPath = path.join(root, 'bin', 'mousa-karaoke-engine');
    const manifestPath = path.join(root, 'manifest.json');
    if (existsSync(binaryPath) && verifyPinnedBinary(binaryPath, manifestPath, false)) {
      return binaryPath;
    }
  }
  return null;
}
