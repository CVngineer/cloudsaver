/* Fixed, credential-free network diagnostics. Safe to execute in older images. */
(async () => {
  const axios = require('axios');
  const dns = require('node:dns').promises;
  const started = Date.now();
  const result = { runtime: process.version, dns: [], requests: [] };
  try { result.dns = (await dns.lookup('www.rottentomatoes.com', { all: true })).map(({ family }) => ({ family })); }
  catch (error) { result.dnsError = String(error.code || 'DNS_ERROR').slice(0, 40); }
  for (const mode of ['default', 'direct-ipv4']) {
    const at = Date.now();
    try {
      const response = await axios.get('https://www.rottentomatoes.com/cnapi/browse/movies_at_home/sort%3Apopular', {
        timeout: 9000, signal: AbortSignal.timeout(10000), maxRedirects: 0, maxContentLength: 2000000,
        headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 CloudSaver MediaRankings' },
        ...(mode === 'direct-ipv4' ? { proxy: false, family: 4 } : {}),
      });
      result.requests.push({ mode, status: response.status, durationMs: Date.now() - at, items: Array.isArray(response.data?.grid?.list) ? response.data.grid.list.length : 0, valid: Array.isArray(response.data?.grid?.list) && typeof response.data?.pageInfo?.hasNextPage === 'boolean' });
    } catch (error) {
      result.requests.push({ mode, durationMs: Date.now() - at, status: error.response?.status || null, code: String(error.code || 'NETWORK_ERROR').slice(0, 40), causeCode: String(error.cause?.code || '').slice(0, 40) });
    }
  }
  for (const mode of ['default', 'direct', 'direct-ipv4']) {
    await Promise.all([0, 20].map(async (offset) => {
      const at = Date.now();
      try {
        const response = await axios.get('https://movie.douban.com/j/search_subjects', {
          params: { type: 'movie', tag: '热门', sort: 'recommend', page_limit: 20, page_start: offset },
          timeout: 9000, signal: AbortSignal.timeout(10000), maxRedirects: 0, maxContentLength: 2000000,
          headers: { Accept: 'application/json,text/html', 'User-Agent': 'Mozilla/5.0 CloudSaver MediaRankings', Referer: 'https://movie.douban.com/' },
          ...(mode === 'default' ? {} : { proxy: false }), ...(mode === 'direct-ipv4' ? { family: 4 } : {}),
        });
        result.requests.push({ source: 'douban', offset, mode, status: response.status, durationMs: Date.now() - at, items: Array.isArray(response.data?.subjects) ? response.data.subjects.length : 0, valid: Array.isArray(response.data?.subjects) });
      } catch (error) {
        result.requests.push({ source: 'douban', offset, mode, durationMs: Date.now() - at, status: error.response?.status || null, code: String(error.code || 'NETWORK_ERROR').slice(0, 40), causeCode: String(error.cause?.code || '').slice(0, 40) });
      }
    }));
  }
  // Run the deployed compiled service with a DB-denying stub, never initialize models.
  const fs = require('node:fs'), vm = require('node:vm');
  const servicePath = '/app/dist/services/MediaRankingService.js';
  if (fs.existsSync(servicePath)) {
    let blockedDatabaseCalls = 0;
    const module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(servicePath, 'utf8'), { module, exports: module.exports, URL, AbortSignal, require(name) {
      if (name === '../models/GlobalSetting') return { __esModule: true, default: { async findOne() { blockedDatabaseCalls++; throw new Error('DB_DISABLED_IN_PROBE'); } } };
      if (name === '../utils/secret') return { decryptSecret() { throw new Error('SECRET_DISABLED_IN_PROBE'); } };
      if (['axios', 'tunnel', 'node:buffer'].includes(name)) return require(name);
      throw new Error('UNEXPECTED_IMPORT');
    } });
    const at = Date.now(), service = new module.exports.MediaRankingService();
    const data = await service.list('douban-movie-hot', '1', '40', true);
    result.compiledService = { source: 'douban', pageSize: data.pagination.pageSize, items: data.items.length, errorCode: data.error?.code || null, publicSlots: Object.prototype.hasOwnProperty.call(data, 'slots'), blockedDatabaseCalls, durationMs: Date.now() - at };
  }
  result.durationMs = Date.now() - started;
  process.stdout.write(JSON.stringify(result));
})().catch(() => { process.stdout.write(JSON.stringify({ error: 'PROBE_FAILED' })); process.exitCode = 1; });
