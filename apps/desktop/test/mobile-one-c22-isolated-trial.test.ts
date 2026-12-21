import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildStoragePolicy } from '../scripts/build-storage-root.mjs';
import { buildCoreEnvironment } from '../src/main/core-environment.js';
import { buildMobileBonjourArgs } from '../src/main/mobile-bonjour.js';
import { createMobileConnectionSettings } from '../src/main/mobile-settings.js';
import {
  initializeStartupTestPaths,
  readStartupTestConfiguration,
} from '../src/main/startup-test-config.js';
import type { MobileOwnerPrivateRequest, MobileOwnerPrivateResult } from '../../../packages/bridge-core/src/mobile/types.js';

function createExternalTrialDir(prefix: string): string {
  const policy = buildStoragePolicy();
  const tempRoot = policy.check(path.join(policy.root, 'tmp'));
  mkdirSync(tempRoot, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(path.join(tempRoot, prefix));
  return policy.check(dir, { mustExist: true });
}

test('MO706-C22：isolated trial 配置严格限定外置卷目录、拒绝正式包与内部路径/符号链接', (t) => {
  const validDir = createExternalTrialDir('musicbridge-isolated-trial-unit-');
  const symlinkDir = `${validDir}-link`;
  const wrongPrefixDir = createExternalTrialDir('musicbridge-wrong-prefix-');
  const filePath = path.join(validDir, 'musicbridge-isolated-trial-file');
  writeFileSync(filePath, 'not-a-dir');
  symlinkSync(validDir, symlinkDir);
  t.after(() => {
    rmSync(symlinkDir, { force: true });
    rmSync(validDir, { recursive: true, force: true });
    rmSync(wrongPrefixDir, { recursive: true, force: true });
  });

  // 正常启动不携带新字段
  const plain = readStartupTestConfiguration({});
  assert.equal(Object.hasOwn(plain, 'isolatedTrialUserDataDirectory'), false);

  // 合法外置隔离目录通过
  const parsed = readStartupTestConfiguration({
    MUSIC_BRIDGE_ISOLATED_TRIAL: '1',
    MUSIC_BRIDGE_ISOLATED_TRIAL_USER_DATA_DIR: validDir,
  });
  assert.equal(parsed.isStartupTest, false);
  assert.equal(parsed.isolatedTrialUserDataDirectory, validDir);

  // 未打包开发态成功绑定 userData 与 sessionData
  const writes: Array<[string, string]> = [];
  const bound = initializeStartupTestPaths(parsed, false, {
    isReady: () => false,
    isPackaged: false,
    setPath(name, value) {
      writes.push([name, value]);
    },
  });
  assert.equal(bound, validDir);
  assert.deepEqual(writes, [
    ['userData', validDir],
    ['sessionData', validDir],
  ]);

  // 正式打包应用（如 M2 Max 7.10.11 (271)）硬拒绝隔离试验环境变量
  assert.throws(
    () =>
      initializeStartupTestPaths(parsed, false, {
        isReady: () => false,
        isPackaged: true,
        setPath() {
          assert.fail('正式打包应用绝不得切换 userData');
        },
      }),
    /forbidden in packaged builds/u,
  );

  // 缺少标志、值非法、与其他测试模式混用均拒绝
  assert.throws(
    () => readStartupTestConfiguration({ MUSIC_BRIDGE_ISOLATED_TRIAL_USER_DATA_DIR: validDir }),
    /requires MUSIC_BRIDGE_ISOLATED_TRIAL=1/u,
  );
  assert.throws(
    () => readStartupTestConfiguration({ MUSIC_BRIDGE_ISOLATED_TRIAL: 'true', MUSIC_BRIDGE_ISOLATED_TRIAL_USER_DATA_DIR: validDir }),
    /must be exactly 1/u,
  );
  assert.throws(
    () => readStartupTestConfiguration({ MUSIC_BRIDGE_ISOLATED_TRIAL: '1' }),
    /is required/u,
  );
  assert.throws(
    () =>
      readStartupTestConfiguration({
        MUSIC_BRIDGE_ISOLATED_TRIAL: '1',
        MUSIC_BRIDGE_ISOLATED_TRIAL_USER_DATA_DIR: validDir,
        MUSIC_BRIDGE_UI_E2E: '1',
      }),
    /cannot be combined/u,
  );

  // 拒绝内部系统路径、非规定前缀、普通文件与符号链接
  assert.throws(
    () =>
      readStartupTestConfiguration({
        MUSIC_BRIDGE_ISOLATED_TRIAL: '1',
        MUSIC_BRIDGE_ISOLATED_TRIAL_USER_DATA_DIR: path.join(os.homedir(), 'Library', 'Application Support', 'Mousa'),
      }),
    /invalid isolated trial directory name/u,
  );
  assert.throws(
    () =>
      readStartupTestConfiguration({
        MUSIC_BRIDGE_ISOLATED_TRIAL: '1',
        MUSIC_BRIDGE_ISOLATED_TRIAL_USER_DATA_DIR: wrongPrefixDir,
      }),
    /invalid isolated trial directory name/u,
  );
  assert.throws(
    () =>
      readStartupTestConfiguration({
        MUSIC_BRIDGE_ISOLATED_TRIAL: '1',
        MUSIC_BRIDGE_ISOLATED_TRIAL_USER_DATA_DIR: filePath,
      }),
    /non-symlink directory/u,
  );
  assert.throws(
    () =>
      readStartupTestConfiguration({
        MUSIC_BRIDGE_ISOLATED_TRIAL: '1',
        MUSIC_BRIDGE_ISOLATED_TRIAL_USER_DATA_DIR: symlinkDir,
      }),
    /non-symlink directory/u,
  );
  if (process.platform === 'darwin') {
    const internalTmp = mkdtempSync(path.join(realpathSync('/tmp'), 'musicbridge-isolated-trial-int-'));
    t.after(() => rmSync(internalTmp, { recursive: true, force: true }));
    assert.throws(
      () =>
        readStartupTestConfiguration({
          MUSIC_BRIDGE_ISOLATED_TRIAL: '1',
          MUSIC_BRIDGE_ISOLATED_TRIAL_USER_DATA_DIR: internalTmp,
        }),
      /external dev root/u,
    );
  }
});

test('MO706-C22：isolatedTrial 强制开启 CORE_TEST_MODE 并剥离真实凭据与外部副作用', () => {
  const coreEnv = buildCoreEnvironment(
    {
      NETEASE_COOKIE: 'synthetic-cookie-must-not-leak',
      MUSIC_BRIDGE_UNRELATED_SECRET: 'canary',
      LOG_LEVEL: 'info',
    },
    {
      startupTest: false,
      uiE2e: false,
      isolatedTrial: true,
      coreCrashGate: false,
      dataDirectory: '/Volumes/LifeWeave/Developer/CommandLine/tmp/musicbridge-isolated-trial-x/data',
    },
  );
  assert.equal(coreEnv.NODE_ENV, 'test');
  assert.equal(coreEnv.MUSIC_BRIDGE_CORE_TEST_MODE, '1');
  assert.equal(Object.hasOwn(coreEnv, 'NETEASE_COOKIE'), false);
  assert.equal(Object.hasOwn(coreEnv, 'MUSIC_BRIDGE_UNRELATED_SECRET'), false);
  assert.equal(coreEnv.MUSIC_BRIDGE_DATA_DIRECTORY, '/Volumes/LifeWeave/Developer/CommandLine/tmp/musicbridge-isolated-trial-x/data');
});

test('MO706-C22：mobileConnectionSettings 隔离模式默认 45399、静默 Bonjour 并区分显示名称', async (t) => {
  const dir = createExternalTrialDir('musicbridge-isolated-trial-ms-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const key = randomBytes(32);
  const datasetId = randomUUID();
  let authSealed: { revision: number; commitId: string; sealed: Uint8Array } | null = null;
  let bonjourStartCalls = 0;

  // Bonjour 名称前缀验证（生产保持 Mousa，隔离可选 Mousa Trial）
  const prodArgs = buildMobileBonjourArgs({ serverId: `server:${randomUUID()}`, host: '192.168.1.50', port: 45391 }, 'Host-A.local');
  const trialArgs = buildMobileBonjourArgs({ serverId: `server:${randomUUID()}`, host: '192.168.1.88', port: 45399 }, 'Host-B.local', 'Mousa Trial');
  assert.equal(prodArgs[1], 'Mousa Host-A');
  assert.equal(trialArgs[1], 'Mousa Trial Host-B');

  const settings = createMobileConnectionSettings({
    directory: path.join(dir, 'mobile-connection'),
    environment: 'development',
    defaultPort: 45399,
    displayNamePrefix: 'Mousa Trial',
    disableBonjour: true,
    protector: {
      encryptString(value) {
        const iv = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm', key, iv);
        const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
        return Buffer.concat([iv, cipher.getAuthTag(), body]);
      },
      decryptString(value) {
        const cipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12));
        cipher.setAuthTag(value.subarray(12, 28));
        return Buffer.concat([cipher.update(value.subarray(28)), cipher.final()]).toString('utf8');
      },
    },
    currentDataset: async () => datasetId,
    isCoreReady: () => true,
    resizeArtwork: (bytes) => bytes,
    requestOwner: async (req: MobileOwnerPrivateRequest): Promise<MobileOwnerPrivateResult> => {
      if (req.kind === 'load') {
        if (!authSealed) return { kind: 'missing', datasetId: req.datasetId, revision: 0 };
        return { kind: 'sealed', datasetId: req.datasetId, ...authSealed };
      }
      if (req.kind === 'playback-load') {
        return { kind: 'missing', datasetId: req.datasetId, revision: 0 };
      }
      if (req.kind === 'save') {
        authSealed = { revision: req.request.expectedRevision + 1, commitId: req.request.commitId, sealed: new Uint8Array(req.request.sealed) };
        return { kind: 'saved', datasetId: req.datasetId, revision: authSealed.revision, commitId: authSealed.commitId };
      }
      throw new Error(`Unexpected owner kind: ${req.kind}`);
    },
    nearbyPairing: {
      publisher: {
        getState: () => ({ status: 'stopped' }),
        start: async () => { bonjourStartCalls++; },
        stop: async () => {},
      },
      show: async () => {},
      dismiss: () => {},
    },
  });
  t.after(async () => { await settings.close(); });

  await settings.restore();
  const initial = await settings.get();
  assert.equal(initial.enabled, false);
  assert.equal(initial.port, 45399);

  const started = await settings.configure({ enabled: true, host: '127.0.0.1', port: 45399 });
  assert.equal(started.state, 'ready');
  assert.equal(started.port, 45399);
  assert.equal(bonjourStartCalls, 0);
  assert.ok(started.connection?.baseURL === 'https://127.0.0.1:45399');
});

test('MO706-C22：one-isolated-desktop-trial.mjs 拒绝 45391/公网地址/越界清理，且可完成安全回退清理', (t) => {
  const scriptPath = path.resolve(process.cwd(), 'scripts/one-isolated-desktop-trial.mjs');

  assert.throws(
    () => execFileSync(process.execPath, [scriptPath, '--check-only', '--port', '45391'], { encoding: 'utf8', stdio: 'pipe' }),
    /45391/u,
  );
  assert.throws(
    () => execFileSync(process.execPath, [scriptPath, '--check-only', '--host', '8.8.8.8'], { encoding: 'utf8', stdio: 'pipe' }),
    /私有 IPv4/u,
  );
  assert.throws(
    () => execFileSync(process.execPath, [scriptPath, '--clean', path.join(os.homedir(), 'Library', 'Application Support', 'Mousa')], { encoding: 'utf8', stdio: 'pipe' }),
    /批准根之下|构建目录/u,
  );

  // 安全清理外置隔离目录
  const tempTrialDir = createExternalTrialDir('musicbridge-isolated-trial-clean-');
  t.after(() => { if (existsSync(tempTrialDir)) rmSync(tempTrialDir, { recursive: true, force: true }); });
  writeFileSync(path.join(tempTrialDir, 'synthetic.txt'), 'ok');
  const cleanOut = execFileSync(process.execPath, [scriptPath, '--clean', tempTrialDir], { encoding: 'utf8' });
  const parsedClean = JSON.parse(cleanOut);
  assert.equal(parsedClean.ok, true);
  assert.equal(parsedClean.removedDir, tempTrialDir);
  assert.equal(existsSync(tempTrialDir), false);
});
