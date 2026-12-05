import assert from 'node:assert/strict';
import test from 'node:test';
import { validateIpcRequest, validateIpcResponseForCommand } from '@music-bridge/contracts';
import { BridgeController } from '../../src/application/bridge-controller.js';
import { createTestBridgeRuntime } from '../../src/runtime.js';

import { StreamRegistry } from '../../src/stream/registry.js';
import { StreamGateway } from '../../src/stream/gateway.js';
import { createLogger } from '../../src/shared/logger.js';

function isValidModeResult(result: unknown): boolean {
  return validateIpcResponseForCommand({ version: 1, id: 'r1', ok: true, result }, 'playback.setMode').ok;
}

test('playback.setMode 契约校验接受合法模式并拒绝未知字段或空请求', () => {
  assert.equal(validateIpcRequest({ version: 1, id: '1', command: 'playback.setMode', payload: { shuffle: true } }).ok, true);
  assert.equal(validateIpcRequest({ version: 1, id: '2', command: 'playback.setMode', payload: { repeatMode: 'one' } }).ok, true);
  assert.equal(validateIpcRequest({ version: 1, id: '3', command: 'playback.setMode', payload: { shuffle: false, repeatMode: 'all' } }).ok, true);
  assert.equal(validateIpcRequest({ version: 1, id: '4', command: 'playback.setMode', payload: {} }).ok, false);
  assert.equal(validateIpcRequest({ version: 1, id: '5', command: 'playback.setMode', payload: { repeatMode: 'invalid' } }).ok, false);
  assert.equal(validateIpcRequest({ version: 1, id: '6', command: 'playback.setMode', payload: { shuffle: true, extra: 1 } }).ok, false);
});

test('synthetic runtime 支持切换 shuffle 与 repeatMode 并通过契约校验', async () => {
  const runtime = createTestBridgeRuntime();
  try {
    const snap1 = await runtime.playbackSetMode!({ shuffle: true, repeatMode: 'all' });
    assert.equal(snap1.shuffle, true);
    assert.equal(snap1.repeatMode, 'all');
    assert.equal(isValidModeResult(snap1), true);

    const snap2 = await runtime.playbackSetMode!({ repeatMode: 'one' });
    assert.equal(snap2.shuffle, true);
    assert.equal(snap2.repeatMode, 'one');
    assert.equal(isValidModeResult(snap2), true);
  } finally {
    await runtime.shutdown();
  }
});

test('BridgeController 正确维护 shuffle/repeatMode 状态与队列边界能力', async () => {
  const logger = createLogger('error'), registry = new StreamRegistry();
  const gateway = new StreamGateway({ host: '127.0.0.1', port: 0, publicBaseUrl: 'http://127.0.0.1:0', registry, logger });
  const controller = new BridgeController({
    logger, gateway, registry,
    roon: {
      getState: () => ({ status: 'ready', selectedZoneId: 'zone-1', zones: [], canPause: true, canResume: true }),
      setTerminalHandler: () => {},
      setTimeHandler: () => {},
      onStateChange: () => () => {},
      stop: async () => {},
    } as never,
    netease: { configured: true } as never,
  });

  const initial = controller.getPlaybackState();
  assert.equal(initial.shuffle, false);
  assert.equal(initial.repeatMode, 'none');

  await controller.setPlaybackMode({ shuffle: true, repeatMode: 'one' });
  const updated = controller.getPlaybackState();
  assert.equal(updated.shuffle, true);
  assert.equal(updated.repeatMode, 'one');
  assert.equal(isValidModeResult(updated), true);

  await controller.setPlaybackMode({ shuffle: false, repeatMode: 'all' });
  const loopAll = controller.getPlaybackState();
  assert.equal(loopAll.shuffle, false);
  assert.equal(loopAll.repeatMode, 'all');
});
