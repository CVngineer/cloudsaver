import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';

const source = fs.readFileSync(new URL('../scripts/quark-offline-probe.cjs', import.meta.url), 'utf8');

async function run({ personal = ['encrypted-cookie'], global = [], userId, magnet, encoding = 'json', knownUser = true, brokenAdapter = false, networkError = false } = {}) {
  const queries = [];
  let output = '', usedCookie, usedMagnet, closed = false;
  const process = { argv: ['node', ...(magnet ? [userId || '-', magnet, encoding] : (userId ? [userId] : []))], stdout: { write: (text) => { output += text; } }, exitCode: 0 };
  class Database {
    constructor(path, mode, callback) {
      assert.equal(path, '/app/data/database.sqlite');
      assert.equal(mode, 1);
      queueMicrotask(() => callback(null));
    }
    all(sql, values, callback) {
      queries.push({ sql, values });
      assert.match(sql, /^SELECT /);
      const rows = sql.includes('FROM users') ? (knownUser ? [{ userId }] : [])
        : (sql.includes('FROM user_settings') ? personal : global).map((quarkCookie) => ({ quarkCookie }));
      callback(null, rows);
    }
    close(callback) { closed = true; callback(); }
  }
  const dependencies = {
    sqlite3: { Database, OPEN_READONLY: 1 },
    dotenv: { config: () => {} },
    '/app/dist/utils/secret.js': { decryptSecret: () => 'private-cookie-marker' },
    '/app/dist/services/quark/QuarkOfflineAdapter.js': { QuarkOfflineAdapter: class {
      constructor({ cookie }) { usedCookie = cookie; }
      async probeReadOnly() {
        if (networkError) throw new Error('private-cookie-marker with config/request');
        return { account: { outcome: 'confirmed' }, capabilities: { parse: false } };
      }
      async probeParseCompatibility(value, encoding) {
        usedMagnet = value;
        assert.equal(encoding, 'json');
        return { account: { outcome: 'confirmed' }, parse: { outcome: 'rejected' } };
      }
      async parse(value) {
        usedMagnet = value;
        return { providerToken: 'private-cookie-marker', finished: true, totalSize: 42, files: [{ id: 'leaf-1', name: 'private-cookie-marker' }] };
      }
      getCapabilities() { return { parse: true, submit: false, poll: false }; }
    } },
  };
  await vm.runInNewContext(source, {
    process, Date, Promise, Error, queueMicrotask,
    require: (name) => {
      if (brokenAdapter && name.endsWith('QuarkOfflineAdapter.js')) throw new Error('private path');
      if (!(name in dependencies)) throw new Error('Unexpected dependency');
      return dependencies[name];
    },
  });
  assert.ok(!output.includes('private-cookie-marker'));
  assert.ok(!output.includes('encrypted-cookie'));
  return { result: JSON.parse(output), queries, usedCookie, usedMagnet, closed, exitCode: process.exitCode };
}

test('probe opens SQLite read-only and keeps all credentials inside process', async () => {
  const h = await run();
  assert.equal(h.result.credentialSource, 'personal');
  assert.equal(h.result.cloudWritesPerformed, false);
  assert.equal(h.usedCookie, 'private-cookie-marker');
  assert.equal(h.closed, true);
  assert.equal(h.exitCode, 0);
});

test('probe refuses ambiguous personal accounts without selecting an arbitrary owner', async () => {
  const h = await run({ personal: ['encrypted-cookie', 'other-cookie'] });
  assert.equal(h.result.error, 'ACCOUNT_SELECTION_REQUIRED');
  assert.equal(h.usedCookie, undefined);
  assert.equal(h.closed, true);
  assert.equal(h.exitCode, 60);
});

test('explicit account selection binds SQL and retains global fallback', async () => {
  const h = await run({ userId: 'user-1', personal: [], global: ['encrypted-cookie'] });
  assert.equal(h.result.credentialSource, 'global');
  assert.deepEqual(JSON.parse(JSON.stringify(h.queries[1].values)), ['user-1']);
  const unknown = await run({ userId: 'missing-user', knownUser: false });
  assert.equal(unknown.result.error, 'USER_NOT_FOUND');
  assert.equal(unknown.usedCookie, undefined);
});

test('missing adapter and raw transport failures return only fixed error codes', async () => {
  const missing = await run({ brokenAdapter: true });
  assert.equal(missing.result.error, 'ADAPTER_NOT_DEPLOYED');
  const failed = await run({ networkError: true });
  assert.equal(failed.result.error, 'DIAGNOSTIC_FAILED');
  assert.equal(failed.closed, true);
});

test('explicit parse diagnostics use the separate adapter probe and submit no cloud task', async () => {
  const magnet = 'magnet:?xt=urn:btih:948AAAE797D94AA4CE6136790D56AC1BFD5128B6';
  const h = await run({ magnet });
  assert.equal(h.usedMagnet, magnet);
  assert.equal(h.result.diagnostic, 'quark-parse-compatibility');
  assert.equal(h.result.cloudTasksSubmitted, false);
  assert.equal(h.result.parseRequestPerformed, true);
  assert.equal(h.result.result.parse.outcome, 'rejected');
  assert.equal(h.result.cloudWritesPerformed, undefined);
});

test('verified parse diagnostics exercise the production parser without serializing resources', async () => {
  const h = await run({ magnet: 'magnet:?xt=urn:btih:948AAAE797D94AA4CE6136790D56AC1BFD5128B6', encoding: 'verified-wg' });
  assert.equal(h.result.result.parse.outcome, 'confirmed');
  assert.equal(h.result.result.parse.fileCount, 1);
  assert.equal(h.result.result.parse.finished, true);
  assert.equal(h.result.result.capabilities.parse, true);
  assert.equal(h.result.cloudTasksSubmitted, false);
  assert.equal(h.exitCode, 0);
});
