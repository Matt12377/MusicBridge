import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { isMobileCorePrivateCall, isMobileOwnerPrivateRequest, isMobileOwnerPrivateResult } from '../../src/mobile/owner-protocol.js';

test('闭集私有信封拒绝可克隆强制转换对象及字符串状态，不调用getter', () => {
  const datasetId = randomUUID(), request = { kind: 'catalog', datasetId, request: { operation: { toString: 'x' }, serverId: randomUUID(), offset: 0, limit: 1, q: '', albumId: null, itemId: null, expectedRevision: null } };
  assert.doesNotThrow(() => assert.equal(isMobileCorePrivateCall({ type: 'mobile-main-request', id: randomUUID(), request: structuredClone(request) }), false));
  const load = { kind: 'load' as const, datasetId };
  assert.equal(isMobileOwnerPrivateResult({ kind: 'mobile-error', status: '503', code: 'BUSY', retryable: false, outcome: null }, load), false);
  assert.equal(isMobileOwnerPrivateResult({ kind: 'mobile-error', status: 503, code: { toString: 'x' }, retryable: false, outcome: null }, load), false);
  let reads = 0; const getter = { kind: 'load', get datasetId() { reads++; return datasetId; } };
  assert.equal(isMobileOwnerPrivateRequest(getter), false); assert.equal(reads, 0);
  // 002开启值只属于可信私有请求；缺省仍兼容001，任何自报强制转换或新增可用性字段都拒绝。
  const catalog = { operation: 'listTracks', serverId: randomUUID(), offset: 0, limit: 1, q: '', albumId: null, itemId: null, expectedRevision: null };
  const catalogRequest = (value: object) => ({ kind: 'catalog', datasetId, request: value });
  assert.equal(isMobileOwnerPrivateRequest(catalogRequest(catalog)), true);
  for (const enabled of [false, true]) assert.equal(isMobileOwnerPrivateRequest(catalogRequest({ ...catalog, catalogPlaybackEnabled: enabled })), true);
  for (const forged of [undefined, null, 0, 1, 'true', { valueOf: true }]) {
    assert.equal(isMobileOwnerPrivateRequest(catalogRequest({ ...catalog, catalogPlaybackEnabled: forged })), false);
  }
  const flagGetter = { ...catalog, get catalogPlaybackEnabled() { reads++; return true; } };
  assert.equal(isMobileOwnerPrivateRequest(catalogRequest(flagGetter)), false); assert.equal(reads, 0);
  const hiddenFlag = Object.defineProperty({ ...catalog }, 'catalogPlaybackEnabled', { value: true, enumerable: false });
  assert.equal(isMobileOwnerPrivateRequest(catalogRequest(hiddenFlag)), false);
  assert.equal(isMobileOwnerPrivateRequest(catalogRequest({ ...catalog, catalogPlaybackEnabled: true, availability: 'available' })), false);
});
test('私有密文二进制拒绝Shared、子类及隐藏getter，不伪称完整原字节', () => {
  const datasetId = randomUUID();
  const request = (sealed: unknown) => ({ kind: 'save', datasetId, request: { datasetId, expectedRevision: 0, commitId: randomUUID(), sealed } });
  assert.equal(isMobileOwnerPrivateRequest(request(new Uint8Array([1, 2, 3]))), true);
  assert.equal(isMobileOwnerPrivateRequest(request(new Uint8Array(new SharedArrayBuffer(3)))), false);
  assert.equal(isMobileOwnerPrivateRequest(request(Buffer.from([1, 2, 3]))), false);
  let reads = 0; const hidden = new Uint8Array([1, 2, 3]); Object.defineProperty(hidden, 'length', { get() { reads++; return 3; } });
  assert.equal(isMobileOwnerPrivateRequest(request(hidden)), false); assert.equal(reads, 0);
  assert.equal(isMobileOwnerPrivateRequest({ ...request(new Uint8Array([1])), request: { datasetId: randomUUID(), expectedRevision: 0, commitId: randomUUID(), sealed: new Uint8Array([1]) } }), false);
});

test('大封面字节只核原生索引数量，不逐字节重新解析数字属性名', () => {
  const datasetId = randomUUID(), artworkId = 'aw:synthetic:1';
  const request = { kind: 'artwork' as const, datasetId, request: { serverId: randomUUID(), artworkId } };
  const data = new Uint8Array(64 * 1024).fill(1);
  const snapshot = { datasetId, ownerEpoch: randomUUID(), libraryRevision: 'mr:synthetic', artworkId,
    selectionRevision: '1', contentType: 'image/jpeg', bytes: data };
  const ownKeys = Reflect.ownKeys;
  let visitedIndices = 0;
  // 同步、仅拦截这一份合成字节的键数组，finally还原；不改变被检字节或生产入口。
  Reflect.ownKeys = value => {
    const keys = ownKeys(value);
    if (value !== data) return keys;
    return new Proxy(keys, { get(target, key, receiver) {
      if (typeof key === 'string' && /^(?:0|[1-9][0-9]*)$/u.test(key)) visitedIndices++;
      return Reflect.get(target, key, receiver);
    } });
  };
  try { assert.equal(isMobileOwnerPrivateResult(snapshot, request), true); }
  finally { Reflect.ownKeys = ownKeys; }
  assert.equal(visitedIndices, 0, '原生Uint8Array已有连续、不可删除的索引，不应每个字节再跑正则与Number转换');
});

test('原生字节护栏拒绝伪造原型、额外字符串或Symbol属性及分离缓冲', () => {
  const datasetId = randomUUID();
  const request = (sealed: unknown) => ({ kind: 'save', datasetId, request: { datasetId, expectedRevision: 0, commitId: randomUUID(), sealed } });
  for (const data of [new Uint8Array([1]), new Uint8Array(64 * 1024)]) {
    assert.equal(isMobileOwnerPrivateRequest(request(data)), true);
  }
  for (const forged of [new Int8Array([-1]), new Uint8ClampedArray([1]), new Uint16Array([257]), new Float64Array([1])]) {
    Object.setPrototypeOf(forged, Uint8Array.prototype);
    assert.equal(isMobileOwnerPrivateRequest(request(forged)), false, '原型不是原生字节类型证明');
  }
  let reads = 0;
  for (const key of ['extra', '01', Symbol('synthetic')]) {
    const extra = new Uint8Array([1, 2, 3]);
    Object.defineProperty(extra, key, { get() { reads++; return 1; }, enumerable: false });
    assert.equal(isMobileOwnerPrivateRequest(request(extra)), false);
  }
  assert.equal(reads, 0);
  const detached = new Uint8Array([1, 2, 3]);
  structuredClone(detached, { transfer: [detached.buffer] });
  assert.equal(isMobileOwnerPrivateRequest(request(detached)), false);
});
