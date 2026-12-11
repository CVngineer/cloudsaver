import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';
const ts = createRequire(new URL('../../frontend/package.json', import.meta.url))('typescript');

function loadSource(path, dependencies) {
  const module = { exports: {} };
  const source = fs.readFileSync(new URL(path, import.meta.url), 'utf8');
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { target: 7, module: 1, esModuleInterop: true } }).outputText, {
    module, exports: module.exports, require: name => {
      if (!(name in dependencies)) throw new Error('Unexpected dependency');
      return dependencies[name];
    },
  });
  return module.exports;
}
const { ensureQuarkOfflineJobSchema: ensure } = loadSource('../src/services/quarkOfflineJobSchema.ts', { sequelize: { QueryTypes: { SELECT: 'select' } } });

// A persistent Python process provides real SQLite transactions without requiring
// a host-specific compiled node-sqlite3 binary in this Windows checkout.
const python = `import sys,json,sqlite3
connection=sqlite3.connect(':memory:',isolation_level=None)
connection.row_factory=sqlite3.Row
connection.execute('PRAGMA foreign_keys=ON')
for line in sys.stdin:
 try:
  request=json.loads(line)
  cursor=connection.execute(request['sql'],request.get('values',[]))
  rows=[dict(row) for row in cursor.fetchall()] if cursor.description else []
  print(json.dumps({'id':request['id'],'rows':rows}),flush=True)
 except Exception as error:
  print(json.dumps({'id':request['id'],'error':str(error)}),flush=True)
`;
async function database(t) {
  const process = spawn('python', ['-u', '-c', python], { stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  let id = 0;
  createInterface({ input: process.stdout }).on('line', line => {
    const result = JSON.parse(line), promise = pending.get(result.id);
    pending.delete(result.id);
    if (result.error) promise.reject(new Error(result.error)); else promise.resolve(result.rows);
  });
  process.on('error', error => { for (const item of pending.values()) item.reject(error); pending.clear(); });
  process.on('exit', code => { if (code) for (const item of pending.values()) item.reject(new Error('SQLite helper exited')); });
  t.after(() => { process.stdin.end(); process.kill(); });
  const db = {
    query: async (sql, options = {}) => new Promise((resolve, reject) => {
      const key = ++id; pending.set(key, { resolve, reject });
      process.stdin.write(JSON.stringify({ id: key, sql, values: options.values }) + '\n');
    }),
    transaction: async callback => {
      await db.query('BEGIN');
      try { const result = await callback({}); await db.query('COMMIT'); return result; }
      catch (error) { await db.query('ROLLBACK'); throw error; }
    },
  };
  await db.query('CREATE TABLE users (userId UUID PRIMARY KEY)');
  await db.query("INSERT INTO users VALUES ('alice'),('bob')");
  return db;
}
async function fixture(db, damaged = true) {
  await db.query(`CREATE TABLE quark_offline_jobs (
    id UUID ${damaged ? 'UNIQUE' : ''} PRIMARY KEY, userId UUID NOT NULL ${damaged ? 'UNIQUE' : ''} REFERENCES users(userId) ${damaged ? '' : 'ON DELETE CASCADE'},
    idempotencyKey UUID NOT NULL ${damaged ? 'UNIQUE' : ''}, requestHash VARCHAR(64) NOT NULL, infoHash VARCHAR(40) NOT NULL,
    title TEXT NOT NULL, targetFolderId VARCHAR(255) NOT NULL, selectedFileCount INTEGER NOT NULL,
    status VARCHAR(255) NOT NULL, progress FLOAT NOT NULL DEFAULT '0', providerTaskId VARCHAR(255),
    savedFileIds JSON NOT NULL DEFAULT '[]', actionId INTEGER, actionStatus VARCHAR(255) NOT NULL DEFAULT 'none',
    nextPollAt DATETIME NOT NULL, createdAt DATETIME NOT NULL, updatedAt DATETIME NOT NULL)`);
  await db.query('CREATE UNIQUE INDEX quark_offline_jobs_user_id_idempotency_key ON quark_offline_jobs (userId,idempotencyKey)');
  await db.query('CREATE INDEX quark_offline_jobs_status_next_poll_at ON quark_offline_jobs (status,nextPollAt)');
  await insert(db, 'historical', 'alice', 'first');
}
async function insert(db, id, user, key) {
  await db.query(`INSERT INTO quark_offline_jobs (id,userId,idempotencyKey,requestHash,infoHash,title,targetFolderId,selectedFileCount,status,progress,providerTaskId,savedFileIds,actionId,actionStatus,nextPollAt,createdAt,updatedAt)
    VALUES (?,?,?,'hash','same-infohash','历史任务','folder',1,'completed',100,'provider-task','["saved-file"]',7,'succeeded','2026-11-14','2026-11-14','2026-11-14')`, { values: [id, user, key] });
}
const snapshot = db => db.query('SELECT * FROM quark_offline_jobs ORDER BY id');

test('the magnet job model opts out of SQLite alter without changing other model options', () => {
  let options;
  class Model { static init(_attributes, value) { options = value; } }
  const type = new Proxy(() => null, { get: () => type });
  loadSource('../src/models/QuarkOfflineJob.ts', {
    sequelize: { DataTypes: type, Model }, '../config/database': { __esModule: true, default: {} },
    './User': { __esModule: true, default: {} },
  });
  const syncOptions = { alter: true, hooks: true };
  options.hooks.beforeSync(syncOptions);
  assert.equal(syncOptions.alter, false);
  assert.equal(syncOptions.hooks, true);
  assert.equal(options.indexes[0].fields.join(','), 'userId,idempotencyKey');
});

test('real SQLite repair preserves history and repeated startups allow multiple jobs per user', async t => {
  const db = await database(t); await fixture(db);
  const original = await snapshot(db);
  assert.equal((await ensure(db)).repaired, true);
  assert.deepEqual(await snapshot(db), original);
  assert.equal((await ensure(db)).repaired, false);
  await insert(db, 'second', 'alice', 'second-key');
  assert.equal((await ensure(db)).repaired, false);
  await insert(db, 'third', 'alice', 'third-key');
  await insert(db, 'other-user', 'bob', 'first');
  await assert.rejects(insert(db, 'duplicate-pair', 'alice', 'first'), /UNIQUE constraint/);
  assert.equal((await snapshot(db)).length, 4);
  assert.deepEqual((await snapshot(db)).find(row => row.id === 'historical'), original[0]);
  await db.query("DELETE FROM users WHERE userId='bob'");
  assert.equal((await snapshot(db)).length, 3, 'the restored user foreign key retains ON DELETE CASCADE');
});

test('healthy real SQLite schema is left unchanged on consecutive startup checks', async t => {
  const db = await database(t); await fixture(db, false);
  const before = await db.query("SELECT type,name,sql FROM sqlite_master WHERE tbl_name='quark_offline_jobs' ORDER BY name");
  assert.equal((await ensure(db)).repaired, false);
  assert.equal((await ensure(db)).repaired, false);
  assert.deepEqual(await db.query("SELECT type,name,sql FROM sqlite_master WHERE tbl_name='quark_offline_jobs' ORDER BY name"), before);
});

test('an interrupted SQLite repair rolls back table replacement and every historical value', async t => {
  const db = await database(t); await fixture(db);
  const original = await snapshot(db);
  const schema = await db.query("SELECT sql FROM sqlite_master WHERE name='quark_offline_jobs'");
  const query = db.query; let failOnce = true;
  db.query = async (sql, options) => {
    if (failOnce && sql.startsWith('CREATE INDEX quark_offline_jobs_status_next_poll_at')) { failOnce = false; throw new Error('Injected index creation failure'); }
    return query(sql, options);
  };
  await assert.rejects(ensure(db), /Injected index creation failure/);
  assert.deepEqual(await snapshot(db), original);
  assert.deepEqual(await db.query("SELECT sql FROM sqlite_master WHERE name='quark_offline_jobs'"), schema);
  assert.equal((await db.query("SELECT name FROM sqlite_master WHERE name='quark_offline_jobs_schema_repair_v1'")).length, 0);
  assert.equal((await ensure(db)).repaired, true);
});

test('unknown SQLite columns, custom indexes, triggers and incoming foreign keys fail closed', async t => {
  for (const change of [
    'ALTER TABLE quark_offline_jobs ADD COLUMN customValue TEXT',
    'CREATE INDEX custom_job_title ON quark_offline_jobs(title)',
    'CREATE TRIGGER custom_job_trigger AFTER INSERT ON quark_offline_jobs BEGIN SELECT 1; END',
    'CREATE TABLE downstream(jobId UUID REFERENCES quark_offline_jobs(id))',
    'CREATE TABLE sqliteXdownstream(jobId UUID REFERENCES quark_offline_jobs(id))',
    'CREATE TABLE uppercase_reference(jobId UUID REFERENCES QUARK_OFFLINE_JOBS(id))',
  ]) {
    const db = await database(t); await fixture(db); await db.query(change);
    const before = await snapshot(db);
    const schema = await db.query('SELECT type,name,sql FROM sqlite_master ORDER BY name');
    await assert.rejects(ensure(db), /Unsupported quark_offline_jobs schema/);
    assert.deepEqual(await snapshot(db), before);
    assert.deepEqual(await db.query('SELECT type,name,sql FROM sqlite_master ORDER BY name'), schema);
  }
});
