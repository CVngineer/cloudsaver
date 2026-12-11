'use strict';
// Local deployed API check. No provider calls, directory creation or save jobs.
const { createHash } = require('node:crypto');
const axios = require('axios');
const sqlite3 = require('sqlite3');
class CheckFailure extends Error {}
function requireCheck(condition, code) { if (!condition) throw new CheckFailure(code); }
function encode(value) {
  if (Buffer.isBuffer(value)) return Buffer.concat([Buffer.from(value.length + ':'), value]);
  if (typeof value === 'string') return encode(Buffer.from(value));
  if (typeof value === 'number') return Buffer.from('i' + value + 'e');
  return Buffer.concat([Buffer.from('d'), ...Object.keys(value).sort().flatMap(key => [encode(key), encode(value[key])]), Buffer.from('e')]);
}
async function main() {
  require('dotenv').config({path:'/app/config/env'});
  const db = await new Promise((resolve,reject) => { const connection = new sqlite3.Database('/app/data/database.sqlite', sqlite3.OPEN_READONLY, error => error ? reject(new CheckFailure('DATABASE_UNAVAILABLE')) : resolve(connection)); });
  let user;
  try {
    const requested = process.argv[1] === '-' ? undefined : process.argv[1];
    const users = await new Promise((resolve,reject) => db.all(requested ? 'SELECT userId,role FROM users WHERE userId=? LIMIT 1' : "SELECT u.userId,u.role FROM users u JOIN user_settings s ON s.userId=u.userId WHERE trim(coalesce(s.quarkCookie,''))<>'' LIMIT 2", requested ? [requested] : [], (error,rows) => error ? reject(new CheckFailure('DATABASE_READ_FAILED')) : resolve(rows)));
    requireCheck(users.length === 1, 'ACCOUNT_SELECTION_REQUIRED');
    user = users[0];
  } finally { await new Promise(resolve => db.close(resolve)); }
  const token = require('jsonwebtoken').sign({userId:user.userId,role:user.role}, process.env.JWT_SECRET, {expiresIn:'2m'});
  const api = axios.create({baseURL:'http://127.0.0.1:8008/api', timeout:20000, maxRedirects:0, maxBodyLength:5*1024*1024, validateStatus:()=>true, headers:{Authorization:`Bearer ${token}`}});
  const jobsBefore = await api.get('/quark/offline/jobs');
  requireCheck(jobsBefore.status === 200 && Array.isArray(jobsBefore.data?.data), 'JOBS_READ_FAILED');
  const info = {length:1,name:'CloudSaver-local-check.txt','piece length':16384,pieces:createHash('sha1').update('x').digest()};
  const expected = 'magnet:?xt=urn:btih:' + createHash('sha1').update(encode(info)).digest('hex');
  const small = encode({info});
  function sized(total) {
    let padding = total - small.length - 18;
    let result = encode({comment:Buffer.alloc(padding,120),info});
    padding += total - result.length;
    result = encode({comment:Buffer.alloc(padding,120),info});
    requireCheck(result.length === total, 'FIXTURE_SIZE_ERROR');
    return result;
  }
  const checks = [];
  async function post(name, body, expectedStatus, expectedCode, extraHeaders = {}) {
    const response = await api.post('/quark/offline/torrent/import', body, {headers:{'Content-Type':'application/x-bittorrent','X-Torrent-Filename':'fixture.torrent',...extraHeaders}});
    requireCheck(response.status === expectedStatus, name + '_STATUS');
    requireCheck(String(response.headers['content-type']).includes('application/json'), name + '_JSON');
    if (expectedCode) requireCheck(response.data?.code === expectedCode, name + '_CODE');
    else requireCheck(response.data?.data?.magnet === expected && response.data.data.fileCount === 1 && response.data.data.totalSize === 1, name + '_METADATA');
    checks.push({name,status:response.status,passed:true});
  }
  await post('valid_small',small,200);
  await post('valid_2MiB_through_nginx',sized(2*1024*1024),200);
  await post('valid_exact_4MiB',sized(4*1024*1024),200);
  await post('over_4MiB',Buffer.alloc(4*1024*1024+1,120),413,'TORRENT_TOO_LARGE');
  await post('fake_script',Buffer.from('<script>throw new Error(1)</script>'),400,'TORRENT_INVALID');
  await post('wrong_extension',small,400,'TORRENT_EXTENSION_REQUIRED',{'X-Torrent-Filename':'fixture.js'});
  await post('compressed_body',small,415,'TORRENT_UNSUPPORTED_ENCODING',{'Content-Encoding':'gzip'});
  await post('wrong_content_type',small,415,'TORRENT_UNSUPPORTED_TYPE',{'Content-Type':'application/octet-stream'});
  const unauth = await axios.post('http://127.0.0.1:8008/api/quark/offline/torrent/import',small,{headers:{'Content-Type':'application/x-bittorrent','X-Torrent-Filename':'fixture.torrent'},timeout:10000,validateStatus:()=>true});
  requireCheck(unauth.status === 401, 'AUTH_REQUIRED');
  checks.push({name:'unauthenticated',status:401,passed:true});
  const jobsAfter = await api.get('/quark/offline/jobs');
  requireCheck(JSON.stringify(jobsBefore.data.data.map(x=>x.id)) === JSON.stringify(jobsAfter.data?.data?.map(x=>x.id)), 'UNEXPECTED_JOB_CHANGE');
  requireCheck(jobsAfter.data.data.every(job => job.magnet === null || /^magnet:\?xt=urn:btih:[0-9a-f]{40}$/.test(job.magnet)), 'HISTORY_MAGNET_INVALID');
  process.stdout.write(JSON.stringify({diagnostic:'torrent-import-deployed-check',checkedAt:new Date().toISOString(),checks,historyMagnetValid:true,jobIdsUnchanged:true,cloudTasksSubmitted:false,providerParseCalled:false,containerTimezone:Intl.DateTimeFormat().resolvedOptions().timeZone,containerLocalTime:new Date().toLocaleString('sv-SE',{hour12:false})})+'\n');
}
main().catch(error => { process.stdout.write(JSON.stringify({diagnostic:'torrent-import-deployed-check',error:error instanceof CheckFailure ? error.message : 'CHECK_FAILED',cloudTasksSubmitted:false})+'\n'); process.exitCode=60; });
