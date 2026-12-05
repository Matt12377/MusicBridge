import assert from 'node:assert/strict';
import test from 'node:test';
import { captureMobileContentOwnerRequest } from '../../src/mobile/owner-content-protocol.js';
import { captureMobileContentCoreResponse, mobileContentRpcFailure, throwMobileContentRpcFailure, type MobileContentCoreRequest } from '../../src/mobile/content-rpc.js';
import { isMobileOwnerCatalogRequest, isMobileOwnerPrivateResult } from '../../src/mobile/owner-protocol.js';
import { MobileServiceError } from '../../src/mobile/types.js';

const scope = {
  serverId: 'srv-1',
  datasetId: '00000000-0000-4000-8000-000000000001',
  deviceId: '00000000-0000-4000-8000-000000000002',
  deviceEpoch: 1,
  accessGeneration: 1,
  ownerEpoch: '00000000-0000-4000-8000-000000000003',
  accountDomain: 'netease:12345',
  providerEpoch: 'pe-1',
};

const sampleSelection = {
  trackId: 'lt:00000000-0000-4000-8000-000000000001:track-1',
  source: 'local' as const,
  versionId: 'v-1',
  contentRevision: 'r-1',
};

test('A02: playlist-manage 协议在四种操作中保留 expectedAccountDomain', () => {
  const mutations = [
    { kind: 'update', playlistId: 'pl-1', expectedRevision: 'rev-1', draft: { title: '新名', icon: 'music.note', description: '' }, expectedAccountDomain: 'netease:12345' },
    { kind: 'remove-track', playlistId: 'pl-1', expectedRevision: 'rev-1', selection: sampleSelection, expectedAccountDomain: 'netease:12345' },
    { kind: 'reorder-tracks', playlistId: 'pl-1', expectedRevision: 'rev-1', orderedSelections: [sampleSelection], expectedAccountDomain: 'netease:12345' },
    { kind: 'delete', playlistId: 'pl-1', expectedCollectionRevision: 'crev-1', expectedAccountDomain: 'netease:12345' },
  ] as const;
  for (const mutation of mutations) {
    const captured = captureMobileContentOwnerRequest({ action: 'playlist-manage', scope, mutation });
    assert.equal(captured.action, 'playlist-manage');
    assert.equal(captured.mutation.expectedAccountDomain, 'netease:12345');
  }
  assert.throws(() => captureMobileContentOwnerRequest({
    action: 'playlist-manage',
    scope,
    mutation: { kind: 'delete', playlistId: 'pl-1', expectedCollectionRevision: 'crev-1', expectedAccountDomain: '' },
  }));
});

test('B03: 只读内容 RPC 保留 retryable=true 与 retryAfterMs，写操作强制 retryable=false', () => {
  const readReq: MobileContentCoreRequest = {
    type: 'mobile-content-core-request',
    id: '00000000-0000-4000-8000-000000000010',
    action: 'album-catalog',
    operation: 'getAlbum',
    mode: 'read',
    scope,
    albumId: 'na:123',
    query: null,
    expectedFingerprint: null,
    expectedRevision: null,
  };
  const readFail = mobileContentRpcFailure(readReq, new MobileServiceError(503, 'BUSY', true, 1000));
  assert.equal(readFail.retryable, true);
  assert.equal(readFail.retryAfterMs, 1000);
  const parsed = captureMobileContentCoreResponse(readFail, readReq);
  assert.ok('kind' in parsed);
  assert.equal(parsed.kind, 'error');
  if (parsed.kind === 'error') {
    assert.equal(parsed.retryable, true);
    assert.equal(parsed.retryAfterMs, 1000);
    assert.throws(
      () => throwMobileContentRpcFailure(parsed),
      (err: unknown) => err instanceof MobileServiceError && err.status === 503 && err.code === 'BUSY' && err.retryable === true && err.retryAfterMs === 1000,
    );
  }

  const writeFail = mobileContentRpcFailure(
    { id: '00000000-0000-4000-8000-000000000011', action: 'playlist-manage' },
    new MobileServiceError(503, 'BUSY', true, 1000),
  );
  assert.equal(writeFail.retryable, false);
  assert.equal(writeFail.retryAfterMs, undefined);
});

test('B01 + B03: owner-protocol 允许只读目录携带 deadlineAtMs 且允许 mobile-error 透传 retryAfterMs', () => {
  const req = {
    operation: 'listAlbums',
    serverId: 'srv-1',
    offset: 0,
    limit: 50,
    q: '',
    albumId: null,
    itemId: null,
    expectedRevision: null,
    catalogPlaybackEnabled: true,
    deadlineAtMs: Date.now() + 10_000,
  };
  assert.equal(isMobileOwnerCatalogRequest(req), true);
  assert.equal(isMobileOwnerCatalogRequest({ ...req, deadlineAtMs: 0 }), false);
  const errResult = { kind: 'mobile-error', status: 503, code: 'BUSY', retryable: true, retryAfterMs: 1000, outcome: null };
  assert.equal(isMobileOwnerPrivateResult(errResult, { kind: 'catalog', datasetId: scope.datasetId, request: req as never }), true);
});
