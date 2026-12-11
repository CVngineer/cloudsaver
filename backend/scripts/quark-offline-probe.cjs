/* Read-only diagnostic. Executed by scripts/cloudsaver.ps1 inside /app.
 * Never initialize Sequelize or serialize raw HTTP/database errors here. */
'use strict';

class ProbeFailure extends Error {
  constructor(code) { super(code); this.code = code; }
}

async function readAccount(requestedUserId) {
  const sqlite3 = require('sqlite3');
  const db = await new Promise((resolve, reject) => {
    const handle = new sqlite3.Database('/app/data/database.sqlite', sqlite3.OPEN_READONLY, (error) => {
      if (error) reject(new ProbeFailure('DATABASE_UNAVAILABLE'));
      else resolve(handle);
    });
  });
  const all = (sql, values = []) => new Promise((resolve, reject) => {
    db.all(sql, values, (error, rows) => error ? reject(new ProbeFailure('DATABASE_READ_FAILED')) : resolve(rows));
  });
  try {
    let personal;
    if (requestedUserId) {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(requestedUserId)) throw new ProbeFailure('INVALID_USER_ID');
      const users = await all('SELECT userId FROM users WHERE userId = ? LIMIT 1', [requestedUserId]);
      if (users.length !== 1) throw new ProbeFailure('USER_NOT_FOUND');
      personal = await all("SELECT quarkCookie FROM user_settings WHERE userId = ? AND trim(coalesce(quarkCookie, '')) <> '' LIMIT 1", [requestedUserId]);
    } else {
      personal = await all("SELECT quarkCookie FROM user_settings WHERE trim(coalesce(quarkCookie, '')) <> '' LIMIT 2");
      if (personal.length > 1) throw new ProbeFailure('ACCOUNT_SELECTION_REQUIRED');
    }
    if (personal.length === 1) return { encryptedCookie: personal[0].quarkCookie, source: 'personal' };
    const global = await all("SELECT quarkCookie FROM global_settings WHERE trim(coalesce(quarkCookie, '')) <> '' ORDER BY id LIMIT 1");
    if (global.length === 1) return { encryptedCookie: global[0].quarkCookie, source: 'global' };
    throw new ProbeFailure('COOKIE_NOT_CONFIGURED');
  } finally {
    await new Promise((resolve) => db.close(() => resolve()));
  }
}

async function main() {
  let Adapter;
  try { ({ QuarkOfflineAdapter: Adapter } = require('/app/dist/services/quark/QuarkOfflineAdapter.js')); }
  catch { throw new ProbeFailure('ADAPTER_NOT_DEPLOYED'); }
  require('dotenv').config({ path: '/app/config/env' });
  const account = await readAccount(process.argv[1] === '-' ? undefined : process.argv[1]);
  let cookie;
  try { cookie = require('/app/dist/utils/secret.js').decryptSecret(account.encryptedCookie); }
  catch { throw new ProbeFailure('CREDENTIAL_DECRYPT_FAILED'); }
  if (typeof cookie !== 'string' || !cookie.trim()) throw new ProbeFailure('COOKIE_NOT_CONFIGURED');
  const adapter = new Adapter({ cookie });
  const parseOnly = process.argv[2] !== undefined;
  let result;
  if (parseOnly && process.argv[3] === 'verified-wg') {
    const resource = await adapter.parse(process.argv[2]);
    result = {
      parse: {
        encoding: 'verified-wg', outcome: 'confirmed', finished: resource.finished,
        fileCount: resource.files.length,
        totalSizeIsFinite: Number.isFinite(resource.totalSize),
        allFilesHaveIds: resource.files.every((file) => typeof file.id === 'string' && file.id.length > 0),
        allFilesHaveNames: resource.files.every((file) => typeof file.name === 'string' && file.name.length > 0),
      },
      capabilities: adapter.getCapabilities(),
    };
  } else {
    result = parseOnly
      ? await adapter.probeParseCompatibility(process.argv[2], process.argv[3] || 'json')
      : await adapter.probeReadOnly();
  }
  process.stdout.write(JSON.stringify({
    diagnostic: parseOnly ? 'quark-parse-compatibility' : 'quark-offline-readonly',
    version: 1,
    checkedAt: new Date().toISOString(),
    credentialSource: account.source,
    ...(parseOnly ? { cloudTasksSubmitted: false, parseRequestPerformed: Boolean(result.parse) } : { cloudWritesPerformed: false }),
    result,
  }) + '\n');
  if (result.account && result.account.outcome !== 'confirmed') process.exitCode = 60;
}

main().catch((error) => {
  process.stdout.write(JSON.stringify({
    diagnostic: process.argv[2] !== undefined ? 'quark-parse-compatibility' : 'quark-offline-readonly',
    version: 1,
    ...(process.argv[2] !== undefined ? { cloudTasksSubmitted: false } : { cloudWritesPerformed: false }),
    error: error instanceof ProbeFailure ? error.code
      : ['INVALID_MAGNET', 'PARSING_NOT_FINISHED', 'UPSTREAM_REJECTED', 'UPSTREAM_UNAVAILABLE', 'INVALID_UPSTREAM_RESPONSE'].includes(error?.code)
        ? error.code : 'DIAGNOSTIC_FAILED',
  }) + '\n');
  process.exitCode = 60;
});
