/* Explicit bounded cloud-write acceptance through the running CloudSaver HTTP API.
 * Saves ONE file <=64MiB to a dedicated folder; never downloads to local disk. */
'use strict';
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const axios = require('axios');
class CheckFailure extends Error { constructor(code, details = {}) { super(code); this.code = code; this.details = details; } }
const checkpoint = { stage: 'startup', submissionAttempted: false };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function userForProbe(requested) {
  const sqlite3 = require('sqlite3');
  const db = await new Promise((resolve, reject) => {
    const connection = new sqlite3.Database('/app/data/database.sqlite', sqlite3.OPEN_READONLY, error => error ? reject(new CheckFailure('DATABASE_UNAVAILABLE')) : resolve(connection));
  });
  try {
    const users = await new Promise((resolve, reject) => db.all(
      requested ? 'SELECT u.userId,u.role FROM users u WHERE u.userId=? LIMIT 1'
        : "SELECT u.userId,u.role FROM users u JOIN user_settings s ON s.userId=u.userId WHERE trim(coalesce(s.quarkCookie,''))<>'' LIMIT 2",
      requested ? [requested] : [], (error, rows) => error ? reject(new CheckFailure('DATABASE_READ_FAILED')) : resolve(rows)));
    if (users.length !== 1) throw new CheckFailure('ACCOUNT_SELECTION_REQUIRED');
    return users[0];
  } finally { await new Promise(resolve => db.close(resolve)); }
}
async function main() {
  require('dotenv').config({ path: '/app/config/env' });
  const user = await userForProbe(process.argv[1] === '-' ? undefined : process.argv[1]);
  const magnet = process.argv[2];
  if (!magnet) throw new CheckFailure('MAGNET_REQUIRED');
  const token = require('jsonwebtoken').sign({ userId: user.userId, role: user.role }, process.env.JWT_SECRET, { expiresIn: '10m' });
  const api = axios.create({ baseURL: 'http://127.0.0.1:8009', timeout: 65000, maxRedirects: 0, headers: { Authorization: `Bearer ${token}` } });
  async function call(method, url, data) {
    let response;
    try { response = await api.request({ method, url, data, validateStatus: () => true }); }
    catch { throw new CheckFailure('API_UNAVAILABLE'); }
    if (response.status >= 400) {
      const knownCodes = ['AUTH_REQUIRED', 'ACCOUNT_REQUIRED', 'ACCOUNT_UNAVAILABLE', 'INVALID_MAGNET', 'UPSTREAM_REJECTED', 'INVALID_UPSTREAM_RESPONSE', 'UPSTREAM_UNAVAILABLE', 'OFFLINE_SERVICE_ERROR', 'INVALID_JOB_REQUEST', 'ACTION_UNAVAILABLE', 'JOB_UNAVAILABLE', 'IDEMPOTENCY_CONFLICT', 'TOO_MANY_JOBS', 'PREVIEW_UNAVAILABLE'];
      throw new CheckFailure('API_HTTP_ERROR', { httpStatus: response.status, ...(knownCodes.includes(response.data?.code) ? { apiCode: response.data.code } : {}) });
    }
    if (response.data?.success === false || (response.data?.code && response.data.code !== 0)) throw new CheckFailure(response.data.code === 'PARSING_NOT_FINISHED' ? 'PARSING_NOT_FINISHED' : 'API_REJECTED');
    return response.data?.data;
  }
  if (process.argv[3] === 'inspect') {
    checkpoint.stage = 'inspect_jobs';
    const jobs = await call('GET', '/quark/offline/jobs');
    process.stdout.write(JSON.stringify({ diagnostic: 'quark-offline-save-inspect', checkedAt: new Date().toISOString(), cloudTasksSubmitted: false, jobs: (Array.isArray(jobs) ? jobs : []).slice(0, 8).map(job => ({ id: job.id, status: job.status, progress: job.progress, actionStatus: job.actionStatus, createdAt: job.createdAt, updatedAt: job.updatedAt })) }) + '\n');
    return;
  }
  checkpoint.stage = 'parse';
  let preview;
  for (let i = 0; i < 15; i++) {
    try { preview = await call('POST', '/quark/offline/parse', { magnet }); break; }
    catch (error) { if (error.code !== 'PARSING_NOT_FINISHED') throw error; await delay(2000); }
  }
  if (!preview) throw new CheckFailure('PARSE_PENDING');
  const file = preview.files.filter(item => item.kind === 'file' && item.size > 0 && item.size <= 64 * 1024 * 1024).sort((a,b) => a.size - b.size)[0];
  if (!file) throw new CheckFailure('NO_SMALL_TEST_FILE');
  const folderName = 'CloudSaver-磁力验收-20261114';
  checkpoint.stage = 'destination';
  const folders = await call('GET', '/quark/folders?parentCid=0');
  let folder = Array.isArray(folders) ? folders.find(item => item.name === folderName) : undefined;
  if (!folder) folder = await call('POST', '/quark/folders', { parentCid: '0', name: folderName });
  const folderId = folder?.cid;
  if (typeof folderId !== 'string') throw new CheckFailure('DESTINATION_UNAVAILABLE');
  let received = 0;
  let receivedContext;
  const server = http.createServer((req, res) => {
    let input = ''; req.on('data', chunk => { if (input.length < 65536) input += chunk; });
    req.on('end', () => { received++; try { receivedContext = JSON.parse(input); } catch {} res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  let actionId;
  let result;
  try {
    checkpoint.stage = 'action_setup';
    const action = await call('POST', '/actions', { name: '磁力验收临时回调-' + randomUUID(), enabled: true, trigger: 'save_success', kind: 'http',
      method: 'POST', url: `http://127.0.0.1:${server.address().port}/completed`, headers: {}, queryParams: {}, contentType: 'json',
      body: JSON.stringify({ jobId: '{{offlineJobId}}', infoHash: '{{resource.infoHash}}' }), delaySeconds: 0, retryCount: 0, retryDelaySeconds: 0 });
    actionId = action?.id;
    if (!actionId) throw new CheckFailure('ACTION_SETUP_FAILED');
    const submission = { previewId: preview.previewId, selectedFileIds: [file.id], targetFolderId: folderId, actionId, idempotencyKey: randomUUID() };
    checkpoint.stage = 'submit';
    checkpoint.submissionAttempted = true;
    let job = await call('POST', '/quark/offline/jobs', submission);
    checkpoint.jobId = job.id;
    checkpoint.stage = 'idempotency';
    const duplicate = await call('POST', '/quark/offline/jobs', submission);
    if (duplicate.id !== job.id) throw new CheckFailure('DUPLICATE_JOB');
    checkpoint.stage = 'poll';
    const deadline = Date.now() + 180000;
    while (Date.now() < deadline && !(job.status === 'completed' && ['succeeded','failed','uncertain'].includes(job.actionStatus)) && !['failed','cancelled','submission_unknown'].includes(job.status)) {
      await delay(2500); job = await call('GET', '/quark/offline/jobs/' + job.id);
    }
    const logs = await call('GET', `/actions/${actionId}/logs`);
    result = { diagnostic: 'quark-offline-save-acceptance', checkedAt: new Date().toISOString(),
      fileCountParsed: preview.files.length, selectedFileCount: 1, selectedBytes: file.size, targetFolderName: folderName,
      jobId: job.id, status: job.status, progress: job.progress, actionStatus: job.actionStatus,
      idempotencyVerified: duplicate.id === job.id, callbackCount: received, actionLogCount: logs?.length ?? 0,
      callbackJobMatched: receivedContext?.jobId === job.id, localDownloadPerformed: false };
    if (job.status !== 'completed' || job.actionStatus !== 'succeeded' || received !== 1 || logs?.length !== 1 || receivedContext?.jobId !== job.id) process.exitCode = 60;
  } finally {
    let cleanupFailed = false;
    if (actionId) { try { await call('DELETE', '/actions/' + actionId); } catch { cleanupFailed = true; } }
    checkpoint.actionCleanupConfirmed = !cleanupFailed;
    await new Promise(resolve => server.close(resolve));
    if (cleanupFailed) throw new CheckFailure('ACTION_CLEANUP_FAILED');
  }
  process.stdout.write(JSON.stringify({ ...result, actionCleanupConfirmed: checkpoint.actionCleanupConfirmed }) + '\n');
}
main().catch(error => {
  process.stdout.write(JSON.stringify({ diagnostic: 'quark-offline-save-acceptance', checkedAt: new Date().toISOString(), error: error instanceof CheckFailure ? error.code : 'ACCEPTANCE_FAILED', ...checkpoint, ...(error instanceof CheckFailure ? error.details : {}) }) + '\n');
  process.exitCode = 60;
});
