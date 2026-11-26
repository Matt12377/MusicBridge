import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { createCollectionRepository } from '../src/collection/repository.js';
import { localCatalogObservationHistoryQuery, verifyLocalCatalogDatabase } from '../src/collection/local-catalog-store.js';
import { verifyLocalScanDatabase } from '../src/collection/local-scan-store.js';
import { readLocalStartupAuditCache, saveLocalStartupAuditCache } from '../src/collection/local-startup-audit-cache.js';

const name = 'local_catalog_ledger_observation';
const definition = "CREATE INDEX local_catalog_ledger_observation ON local_catalog_ledger(CAST(json_extract(result,'$.id') AS TEXT)) WHERE operation='observe-metadata'";
const originalQuery = "SELECT o.data FROM local_catalog_observations o WHERE o.track_id=? AND EXISTS(SELECT 1 FROM local_catalog_ledger l WHERE l.operation='observe-metadata' AND json_extract(l.result,'$.id')=o.id AND l.rowid<? AND l.rowid>?) ORDER BY o.rowid LIMIT 201";
const query = localCatalogObservationHistoryQuery;
const page = { offset: 0, limit: 1 };

async function fixture(t: TestContext, legacy = false) {
  const temporary = process.env.TMPDIR;
  assert.ok(temporary && path.isAbsolute(temporary));
  const directory = await mkdtemp(path.join(temporary, 'catalog-observation-index-'));
  assert.equal(await realpath(directory), directory);
  const file = path.join(directory, 'work.sqlite');
  if (legacy) {
    const bytes = await readFile(new URL('./mbrs002/fixtures/schema30-synthetic.sqlite', import.meta.url));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), '3cf4fd2319904cf5e683f06b6eec6ef58ae1f3ef8a3ed694cb1fad32e08e2344');
    await writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
  }
  const repositories: ReturnType<typeof createCollectionRepository>[] = [];
  const connections: DatabaseSync[] = [];
  function repository(options: { startupAudit?: Awaited<ReturnType<typeof readLocalStartupAuditCache>>; beforeCommit?: (action: string) => void } = {}) {
    const current = createCollectionRepository({
      filePath: file,
      ...(options.startupAudit ? { startupAudit: options.startupAudit } : {}),
      ...(options.beforeCommit ? { beforeCommit: options.beforeCommit } : {}),
    });
    repositories.push(current); return current;
  }
  function native(readOnly = false) {
    const current = new DatabaseSync(file, { readOnly, enableForeignKeyConstraints: true, allowExtension: false });
    current.exec('PRAGMA trusted_schema=OFF');
    if (readOnly) current.exec('PRAGMA query_only=ON');
    connections.push(current); return current;
  }
  t.after(async () => {
    for (const current of repositories) current.close();
    for (const current of connections) if (current.isOpen) current.close();
    assert.equal(await realpath(directory), directory);
    assert.equal(path.dirname(directory), temporary);
    await rm(directory, { recursive: true });
  });
  function old34() {
    const current = repository(); current.list(page); current.close();
    const db = native();
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 34);
    db.exec(`DROP INDEX IF EXISTS ${name}`);
    return db;
  }
  return { file, repository, native, old34 };
}
function indexSQL(db: DatabaseSync) { return db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name=?").get(name)?.sql; }
function businessRows(db: DatabaseSync) {
  return ['collection_models', 'collection_skus', 'inventory_lots', 'physical_copies', 'inventory_ledger',
    'local_catalog_roots', 'local_catalog_assets', 'local_catalog_tracks', 'local_catalog_observations', 'local_catalog_ledger']
    .map(table => ({ table, rows: JSON.parse(JSON.stringify(db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all())) as unknown }));
}

test('观察历史索引：新Owner有精确派生索引但保持schema34', async t => {
  const f = await fixture(t), repository = f.repository(); repository.list(page);
  const db = f.native(true);
  assert.equal(indexSQL(db), definition);
  assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 34);
});

test('观察历史索引：既有34含旧业务行只补索引，重复打开不重建或改变任何旧事实', async t => {
  const f = await fixture(t, true), old = f.old34(), before = businessRows(old);
  assert.ok((before[0]!.rows as unknown[]).length > 0, '必须覆盖真实固定合成旧业务行');
  old.close();
  const repository = f.repository(); repository.list(page);
  const db = f.native(true), schema = db.prepare('PRAGMA schema_version').get()?.schema_version;
  assert.equal(indexSQL(db), definition); assert.deepEqual(businessRows(db), before);
  assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 34);
  db.close(); repository.close();
  const again = f.repository(); again.list(page);
  const reopened = f.native(true);
  assert.equal(reopened.prepare('PRAGMA schema_version').get()?.schema_version, schema);
  assert.deepEqual(businessRows(reopened), before);
});

test('观察历史索引：原SQL自动选择表达式与rowid区间，结果及窗口/观察顺序不变', async t => {
  const f = await fixture(t), repository = f.repository(); repository.list(page);
  const source = f.native(true); assert.equal(indexSQL(source), definition);
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec('CREATE TABLE local_catalog_observations(id TEXT,track_id TEXT,data TEXT);CREATE INDEX local_catalog_observations_track ON local_catalog_observations(track_id);CREATE TABLE local_catalog_ledger(operation TEXT,result TEXT)');
  const observation = db.prepare('INSERT INTO local_catalog_observations VALUES(?,?,?)');
  const ledger = db.prepare('INSERT INTO local_catalog_ledger(rowid,operation,result) VALUES(?,?,?)');
  observation.run('first', 'track', 'old'); observation.run('second', 'track', 'new'); observation.run('unrelated', 'other', 'other');
  ledger.run(10, 'observe-metadata', '{"id":"first"}');
  ledger.run(20, 'observe-metadata', '{"id":"second"}');
  ledger.run(25, 'other', '{"id":"first"}');
  const parameters = ['track', 21, 10] as const;
  const before = db.prepare(originalQuery).all(...parameters);
  assert.deepEqual(before.map(row => row.data), ['new']);
  db.exec(String(indexSQL(source)));
  assert.deepEqual(db.prepare(query).all(...parameters), before);
  const plan = db.prepare('EXPLAIN QUERY PLAN ' + query).all(...parameters).map(row => String(row.detail));
  assert.ok(plan.some(line => line.includes(name) && line.includes('<expr>=?') && line.includes('rowid>?') && line.includes('rowid<?')), plan.join('\n'));
  assert.deepEqual(db.prepare(query).all('track', 20, 0).map(row => row.data), ['old']);
  assert.deepEqual(db.prepare(query).all('track', 21, 0).map(row => row.data), ['old', 'new']);
  // 原TEXT亲和性在JSON全部标量/复合类型上保持；不存在ID与NULL也不能获得资格。
  const values = ['1', '1.0', 'true', 'false', 'null', '{}', '[]', '"text"', '""', '1e30', '"雪"'];
  for (let i = 0; i < values.length; i++) {
    const value = values[i]!;
    for (const id of ['1', '1.0', '0', '{}', '[]', 'text', '', '1.0e+30', '雪', 'missing']) observation.run(id, 'affinity-' + i, 'synthetic-' + id);
    ledger.run(100 + i, 'observe-metadata', '{"id":' + value + '}');
    assert.deepEqual(db.prepare(query).all('affinity-' + i, 1000, 0), db.prepare(originalQuery).all('affinity-' + i, 1000, 0));
  }
  for (let i = 0; i < 250; i++) { observation.run('budget-' + i, 'budget', 'synthetic-' + i); ledger.run(1000 + i, 'observe-metadata', JSON.stringify({ id: 'budget-' + i })); }
  assert.deepEqual(db.prepare(query).all('budget', 2000, 0), db.prepare(originalQuery).all('budget', 2000, 0));
  assert.equal(db.prepare(query).all('budget', 2000, 0).length, 201, '不能把原201哨兵截为200或取消上限');
});

test('观察历史索引：只读Actor可对缺席optional索引的旧34完整核验，不执行DDL', async t => {
  const f = await fixture(t), old = f.old34(); old.close();
  const reader = f.native(true), schema = reader.prepare('PRAGMA schema_version').get()?.schema_version;
  const changes = reader.prepare('SELECT total_changes() n').get()?.n;
  reader.exec('BEGIN'); verifyLocalCatalogDatabase(reader); verifyLocalScanDatabase(reader); reader.exec('ROLLBACK');
  assert.equal(indexSQL(reader), undefined);
  assert.equal(reader.prepare('PRAGMA schema_version').get()?.schema_version, schema);
  assert.equal(reader.prepare('SELECT total_changes() n').get()?.n, changes);
});

test('观察历史索引：同名错误定义必须拒绝且不自动drop或修理', async t => {
  const f = await fixture(t), old = f.old34();
  old.exec(`CREATE INDEX ${name} ON local_catalog_ledger(operation)`);
  const wrong = indexSQL(old), before = businessRows(old); old.close();
  const repository = f.repository();
  assert.throws(() => repository.list(page));
  const reader = f.native(true);
  assert.equal(indexSQL(reader), wrong); assert.deepEqual(businessRows(reader), before);
  assert.throws(() => verifyLocalCatalogDatabase(reader));
});

test('观察历史索引：大小写同名错误对象也必须拒绝，不可把IF NOT EXISTS当核验', async t => {
  const f = await fixture(t), old = f.old34();
  const variant = name.toUpperCase();
  old.exec(`CREATE INDEX ${variant} ON local_catalog_ledger(operation)`);
  const wrong = old.prepare("SELECT sql FROM sqlite_master WHERE name=? COLLATE NOCASE").get(name)?.sql;
  old.close();
  assert.throws(() => f.repository().list(page));
  const reader = f.native(true);
  assert.equal(reader.prepare("SELECT sql FROM sqlite_master WHERE name=? COLLATE NOCASE").get(name)?.sql, wrong);
  assert.throws(() => verifyLocalCatalogDatabase(reader));
});

test('观察历史索引：Owner补建后的故障回滚原事务，索引与业务均无半提交', async t => {
  const f = await fixture(t), old = f.old34(), before = businessRows(old);
  const schema = old.prepare('PRAGMA schema_version').get()?.schema_version; old.close();
  const repository = f.repository({ beforeCommit(action) { if (action === 'ensure-local-catalog-query-indexes') throw new Error('synthetic-index-rollback'); } });
  assert.throws(() => repository.list(page));
  const reader = f.native(true);
  assert.equal(indexSQL(reader), undefined); assert.deepEqual(businessRows(reader), before);
  assert.equal(reader.prepare('PRAGMA schema_version').get()?.schema_version, schema);
});

test('观察历史索引：正确索引已存在时仍可复用有效startup cache，不重复建DDL', async t => {
  const f = await fixture(t), initial = f.repository(); initial.list(page);
  const writer = f.native(); verifyLocalCatalogDatabase(writer); verifyLocalScanDatabase(writer);
  const implementationVersion = 'a'.repeat(64);
  assert.equal(await saveLocalStartupAuditCache(writer, f.file, { implementationVersion }), true);
  const candidate = await readLocalStartupAuditCache(f.file, { implementationVersion }); assert.ok(candidate);
  const schema = writer.prepare('PRAGMA schema_version').get()?.schema_version;
  const repository = f.repository({ startupAudit: candidate }); repository.list(page);
  assert.equal(repository.privateStartupAuditReused, true);
  assert.equal(f.native(true).prepare('PRAGMA schema_version').get()?.schema_version, schema);
});

test('观察历史索引：小库有效旧startup cache不能跨同一未提交DDL恢复，必须走原完整核验', async t => {
  const f = await fixture(t), old = f.old34();
  verifyLocalCatalogDatabase(old); verifyLocalScanDatabase(old);
  const implementationVersion = 'a'.repeat(64);
  assert.equal(await saveLocalStartupAuditCache(old, f.file, { implementationVersion }), true);
  const candidate = await readLocalStartupAuditCache(f.file, { implementationVersion }); assert.ok(candidate);
  const repository = f.repository({ startupAudit: candidate }); repository.list(page);
  assert.equal(indexSQL(f.native(true)), definition);
  assert.equal(repository.privateStartupAuditReused, false, '新DDL必须显式绕开旧候选，不能按新点重新盖旧核验证书');
});
