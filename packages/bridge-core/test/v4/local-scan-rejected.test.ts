import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  isLocalScanRejectedPage,
  isLocalScanRejectedRequest,
  validateIpcRequest,
  validateIpcResponseForCommand,
} from '@music-bridge/contracts';
import { createCollectionRepository } from '../../src/collection/repository.js';
import { authorizeSourceDirectory } from '../../src/recording/source-files.js';

test('localScan.rejected 契约校验接受合法请求与结果并拒绝越界或未知字段', () => {
  const rootId = randomUUID();
  const datasetId = randomUUID();
  const validReq = { libraryRootId: rootId, offset: 0, limit: 50 };
  assert.equal(isLocalScanRejectedRequest(validReq), true);
  assert.equal(validateIpcRequest({ version: 1, id: '1', command: 'localScan.rejected', expectedDatasetId: datasetId, payload: validReq }).ok, true);
  assert.equal(validateIpcRequest({ version: 1, id: '2', command: 'localScan.rejected', expectedDatasetId: datasetId, payload: { ...validReq, failureCode: 'TIMEOUT' } }).ok, true);
  assert.equal(validateIpcRequest({ version: 1, id: '3', command: 'localScan.rejected', expectedDatasetId: datasetId, payload: { ...validReq, limit: 201 } }).ok, false);
  assert.equal(validateIpcRequest({ version: 1, id: '4', command: 'localScan.rejected', expectedDatasetId: datasetId, payload: { ...validReq, extra: 1 } }).ok, false);

  const validRes = {
    libraryRootId: rootId,
    offset: 0,
    limit: 50,
    total: 1,
    hasMore: false,
    summary: [{ failureCode: 'TIMEOUT', count: 1 }],
    items: [{ relative: 'Album/01.flac', failureCode: 'TIMEOUT', parserVersion: 'musicbridge-rust-media/v1' }],
  };
  assert.equal(isLocalScanRejectedPage(validRes), true);
  assert.equal(validateIpcResponseForCommand({ version: 1, id: 'r1', ok: true, result: validRes }, 'localScan.rejected').ok, true);
});

test('localScan.rejected 按失败原因聚合与分页返回未收录文件', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mb-scan-rejected-'));
  try {
    const mediaDir = path.join(dir, 'media');
    mkdirSync(mediaDir);
    const dbPath = path.join(dir, 'collection.sqlite');
    const repo = createCollectionRepository({ filePath: dbPath });
    const datasetId = randomUUID();
    const sourceDir = await authorizeSourceDirectory(mediaDir);
    const source = repo.sources.authorize(randomUUID(), sourceDir);
    const registered = repo.localCatalog.registerRoot({
      commandId: randomUUID(),
      sourceRootId: source.id,
      role: 'library',
    });
    const rootId = registered.id;
    const jobId = randomUUID();
    const batchId = randomUUID();
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec('PRAGMA foreign_keys = OFF');
    const insertState = (relative: string, outcome: 'accepted' | 'rejected', failureCode: string | null) => {
      rawDb.prepare('INSERT INTO local_scan_file_state VALUES(?,?,?,?,?,?,?)').run(
        rootId,
        relative,
        jobId,
        batchId,
        null,
        null,
        JSON.stringify({
          libraryRootId: rootId,
          relative,
          signature: '1:1:100:1:1',
          parserVersion: 'musicbridge-rust-media/v1',
          outcome,
          assetId: null,
          trackId: null,
          failureCode,
          readFacts: null,
        }),
      );
    };
    insertState('A/01.flac', 'accepted', null);
    insertState('B/02.wav', 'rejected', 'TIMEOUT');
    insertState('B/03.wav', 'rejected', 'TIMEOUT');
    insertState('C/04.flac', 'rejected', 'BUDGET_EXCEEDED');
    rawDb.close();

    const all = repo.localScan.rejectedFiles(datasetId, { libraryRootId: rootId, offset: 0, limit: 2 });
    assert.equal(all.total, 3);
    assert.equal(all.hasMore, true);
    assert.deepEqual(all.summary, [
      { failureCode: 'TIMEOUT', count: 2 },
      { failureCode: 'BUDGET_EXCEEDED', count: 1 },
    ]);
    assert.equal(all.items.length, 2);
    assert.equal(isLocalScanRejectedPage(all), true);

    const onlyBudget = repo.localScan.rejectedFiles(datasetId, {
      libraryRootId: rootId,
      failureCode: 'BUDGET_EXCEEDED',
      offset: 0,
      limit: 50,
    });
    assert.equal(onlyBudget.total, 1);
    assert.equal(onlyBudget.items[0]?.relative, 'C/04.flac');
    assert.equal(onlyBudget.summary.length, 2);
    repo.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
