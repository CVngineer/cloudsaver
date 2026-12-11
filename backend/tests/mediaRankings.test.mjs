import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import vm from "node:vm";
import { createRequire } from "node:module";
const ts = createRequire(new URL("../../frontend/package.json", import.meta.url))("typescript");
const serviceCode = ts.transpileModule(fs.readFileSync(new URL("../src/services/MediaRankingService.ts", import.meta.url), "utf8"), { compilerOptions: { target: 7, module: 1, esModuleInterop: true } }).outputText;
const doubanRow = (id = 1, extra = {}) => ({ id: String(id), title: "Fixture Show " + id, rate: "8.3", cover: "https://img3.doubanio.com/view/photo/s_ratio_poster/public/test.jpg", url: `https://movie.douban.com/subject/${id}/`, is_new: true, ...extra });
const rtCard = (id, extra = {}) => ({ mediaUrl: extra.path || "/m/fixture_" + id, posterUri: extra.cover || "https://resizing.flixster.com/fixture.jpg", criticsScore: { score: String(extra.critics ?? 85) }, audienceScore: { score: String(extra.audience ?? 73) }, title: extra.title || "Fixture & Film " + id });
const rtPage = (count = 30, more = true, extra = {}, start = 0) => ({ grid: { list: Array.from({ length: count }, (_, i) => rtCard(start + i, extra)) }, pageInfo: { hasNextPage: more, startCursor: Buffer.from(String(start)).toString("base64"), endCursor: Buffer.from(String(start + count - 1)).toString("base64") } });
function harness(options = {}) {
  const calls = [], settings = []; let now = Date.parse("2026-11-14T04:00:00Z"), key = options.key || "", handler = options.handler || (() => ({ subjects: [doubanRow()] }));
  class Clock extends Date { constructor(...args) { super(...(args.length ? args : [now])); } static now() { return now; } }
  const module = { exports: {} };
  vm.runInNewContext(serviceCode, { module, exports: module.exports, URL, Date: Clock, Error, AbortSignal, require(name) {
    if (name === "node:buffer") return { Buffer };
    if (name === "tunnel") return { __esModule: true, default: { httpsOverHttp: config => ({ fixtureAgent: config }) } };
    if (name === "axios") return { __esModule: true, default: { async get(url, config) { calls.push({ url, config }); return { data: await handler(url, config) }; } } };
    if (name === "../models/GlobalSetting") return { __esModule: true, default: { async findOne(query) { settings.push(query); return { getDataValue: field => field === "tmdbApiKey" ? key : options.proxy?.[field] }; } } };
    if (name === "../utils/secret") return { decryptSecret: value => value };
    throw new Error("Unexpected import " + name);
  } });
  return { ...module.exports, service: new module.exports.MediaRankingService(), calls, settings, advance(ms) { now += ms; }, setKey(value) { key = value; }, setHandler(value) { handler = value; } };
}

test("catalog exposes three real sources and 35 fixed boards while unconfigured TMDB is explicit", async () => {
  const h = harness(), catalog = await h.service.catalog();
  assert.equal(catalog.sources.length, 3); assert.equal(catalog.sources.flatMap(source => source.boards).length, 35);
  assert.equal(catalog.sources.find(source => source.id === "tmdb").status, "requires_configuration");
  assert.ok(catalog.sources.find(source => source.id === "douban").boards.every(board => board.available && !board.path && !board.tag));
  assert.equal(h.calls.length, 0); assert.deepEqual(JSON.parse(JSON.stringify(h.settings[0])), { attributes: ["tmdbApiKey"] });
  h.setKey("inert-key"); assert.equal((await h.service.catalog()).sources[2].status, "available");
  const tmdbBoards = (await h.service.catalog()).sources[2].boards;
  for (const [id, path] of [["tmdb-movie-now-playing", "movie/now-playing"], ["tmdb-tv-on-the-air", "tv/on-the-air"], ["tmdb-tv-airing-today", "tv/airing-today"], ["tmdb-trending-week", "trending/all/week"]]) assert.equal(tmdbBoards.find(board => board.id === id).sourceUrl, "https://www.themoviedb.org/" + path);
});

test("board IDs and bounded integer pagination reject arbitrary URLs, arrays and unsupported pages before I/O", async () => {
  const h = harness();
  for (const [board, page] of [["https://localhost/private", "1"], ["douban-movie-hot", "0"], ["douban-movie-hot", "26"], ["rt-tv-popular", "11"], ["douban-movie-hot", ["1"]], [["douban-movie-hot"], "1"], ["tmdb-movie-popular", "1.2"], ["douban-movie-hot", "01"]]) await assert.rejects(h.service.list(board, page), h.RankingInputError);
  assert.equal(h.calls.length + h.settings.length, 0);
});

test("Douban board/page parameters come only from definitions and normalize true provider ratings", async () => {
  const h = harness({ handler: () => ({ subjects: Array.from({ length: 20 }, (_, i) => doubanRow(i + 1)) }) });
  const result = await h.service.list("douban-movie-scifi", "2");
  assert.equal(h.calls[0].url, "https://movie.douban.com/j/search_subjects");
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls[0].config.params)), { type: "movie", tag: "科幻", sort: "recommend", page_limit: 20, page_start: 20 });
  assert.equal(result.items[0].score, 8.3); assert.equal(result.items[0].scoreScale, 10); assert.equal(result.items[0].isNew, true); assert.equal(result.pagination.hasNext, true);
  assert.equal(h.calls[0].config.maxRedirects, 0); assert.equal(h.calls[0].config.maxContentLength, 2000000); assert.ok(h.calls[0].config.timeout <= 10000);
  assert.ok(!Object.keys(h.calls[0].config.headers).some(key => /cookie/i.test(key)));
});

test("unsafe links and images, invalid ratings and duplicate IDs never leave a source boundary", async () => {
  const h = harness({ handler: () => ({ subjects: [doubanRow(1, { cover: "https://localhost/private" }), doubanRow(1), doubanRow(2, { url: "javascript:alert(1)" }), doubanRow(3, { rate: "100", title: "<b>Title</b>" }), doubanRow(4, { cover: "https://img3.doubanio.com.evil.invalid/view/photo/test" }), doubanRow(5, { url: "https://user:password@movie.douban.com/subject/5/" })] }) });
  const result = await h.service.list("douban-movie-hot");
  assert.equal(result.items.length, 3); assert.equal(result.items[0].cover, ""); assert.equal(result.items[1].score, undefined);
  assert.equal(result.items[2].cover, ""); assert.ok(result.items.every(item => !item.title.includes("<")));
});

test("RT public Browse JSON preserves critic and audience rates including genuine zero percent", async () => {
  const h = harness({ handler: () => rtPage(30, true, { critics: 0, audience: 91 }) });
  const result = await h.service.list("rt-movies-at-home");
  assert.equal(result.items.length, 30); assert.equal(result.items[0].title, "Fixture & Film 0"); assert.equal(result.items[0].score, 0); assert.equal(result.items[0].scoreScale, 100); assert.equal(result.items[0].audienceScore, 91);
  assert.equal(h.calls[0].url, "https://www.rottentomatoes.com/cnapi/browse/movies_at_home/sort%3Apopular");
});

test("RT cursor pagination requests page two without repeating first-page items", async () => {
  const h = harness({ handler: (_url, config) => rtPage(30, true, {}, config.params.after ? Number(Buffer.from(config.params.after, "base64").toString()) + 1 : 0) });
  const first = await h.service.list("rt-tv-popular", "1"), second = await h.service.list("rt-tv-popular", "2");
  assert.equal(second.items.length, 30); assert.equal(second.items[0].title, "Fixture & Film 30"); assert.equal(h.calls[1].config.params.after, "Mjk=");
  assert.ok(second.items.every(item => !first.items.some(previous => previous.id === item.id)));
});

test("RT pagination/verification redesigns return explicit errors instead of fake empty success", async () => {
  for (const handler of [() => "<html>Please log in</html>", () => rtPage(30)]) {
    const h = harness({ handler }); const result = await h.service.list("rt-tv-popular", "2");
    assert.equal(result.items.length, 0); assert.match(result.error.code, /^SOURCE_(FORMAT|PAGINATION)_CHANGED$/);
  }
  const h = harness({ handler: () => rtPage(0, false) }), result = await h.service.list("rt-tv-popular");
  assert.equal(result.items.length, 0); assert.equal(result.error, undefined); assert.equal(result.pagination.hasNext, false);
});

test("TMDB requires existing configuration without network and never emits configuration details", async () => {
  const h = harness(), result = await h.service.list("tmdb-movie-popular");
  assert.equal(result.error.code, "SOURCE_REQUIRES_CONFIGURATION"); assert.equal(result.board.available, false); assert.equal(h.calls.length, 0);
});

test("TMDB official endpoint maps film/TV names, safe posters, years and ten-point scores", async () => {
  const h = harness({ key: "fixture-key", handler: () => ({ page: 2, total_pages: 500, total_results: 10000, results: [{ id: 7, title: "Film", original_title: "Original Film", poster_path: "/poster.jpg", release_date: "2026-01-01", vote_average: 7.4 }, { id: 9, title: "Adult excluded", adult: true }] }) });
  const result = await h.service.list("tmdb-movie-top-rated", "2");
  assert.equal(h.calls[0].url, "https://api.themoviedb.org/3/movie/top_rated"); assert.equal(h.calls[0].config.params.api_key, "fixture-key");
  assert.equal(result.items.length, 1); assert.equal(result.items[0].year, "2026"); assert.equal(result.items[0].scoreScale, 10); assert.equal(result.items[0].cover, "https://image.tmdb.org/t/p/w342/poster.jpg");
  assert.equal(result.pagination.totalPages, 50); assert.equal(result.pagination.hasNext, true); assert.doesNotMatch(JSON.stringify(result), /fixture-key/);
});

test("TMDB bearer tokens stay in headers and trending excludes people without inventing translated titles", async () => {
  const h = harness({ key: "fixture.jwt.token", handler: () => ({ total_pages: 2, results: [{ id: 1, media_type: "person", name: "Person" }, { id: 2, media_type: "tv", name: "电视剧", original_name: "Original TV", first_air_date: "2025-10-01", vote_average: 9, poster_path: "//evil.invalid/image" }] }) });
  const result = await h.service.list("tmdb-trending-week");
  assert.equal(h.calls[0].config.headers.Authorization, "Bearer fixture.jwt.token"); assert.equal(h.calls[0].config.params.api_key, undefined);
  assert.equal(result.items.length, 1); assert.equal(result.items[0].mediaType, "tv"); assert.equal(result.items[0].cover, ""); assert.equal(result.items[0].originalTitle, "Original TV");
});

test("fresh caching and identical inflight coalescing avoid repeated upstream requests", async () => {
  let release; const h = harness({ handler: () => new Promise(resolve => { release = () => resolve({ subjects: [doubanRow()] }); }) });
  const a = h.service.list("douban-movie-hot"), b = h.service.list("douban-movie-hot");
  await Promise.resolve(); assert.equal(h.calls.length, 1); release(); await Promise.all([a, b]);
  const cached = await h.service.list("douban-movie-hot"); assert.equal(h.calls.length, 1); assert.equal(cached.cache.hit, true); assert.equal(cached.cache.stale, false);
});

test("distinct live ranking requests are capped at six without a hidden unbounded queue", async () => {
  const releases = [], h = harness({ handler: () => new Promise(resolve => releases.push(() => resolve({ subjects: [] }))) });
  const requests = Array.from({ length: 6 }, (_, index) => h.service.list("douban-movie-hot", String(index + 1)));
  const blocked = await h.service.list("douban-movie-hot", "7"); assert.equal(blocked.error.code, "SOURCE_BUSY"); assert.equal(h.calls.length, 6);
  releases.forEach(release => release()); await Promise.all(requests);
  assert.equal(h.service.pending.size, 0);
});

test("cache and failure history remain bounded across many board pages", async () => {
  const h = harness({ handler: () => ({ subjects: [] }) });
  for (const board of ["douban-movie-hot", "douban-movie-latest", "douban-movie-top", "douban-movie-chinese", "douban-movie-foreign", "douban-movie-action", "douban-movie-comedy", "douban-movie-romance", "douban-movie-scifi", "douban-movie-animation", "douban-movie-suspense"]) for (let page = 1; page <= 25; page++) await h.service.list(board, String(page));
  assert.equal(h.service.cache.size, 256);
  h.setHandler(() => { throw new Error("fixture outage"); }); h.advance(11 * 60000);
  for (const board of ["douban-movie-hot", "douban-movie-latest", "douban-movie-top", "douban-movie-chinese", "douban-movie-foreign", "douban-movie-action", "douban-movie-comedy", "douban-movie-romance", "douban-movie-scifi", "douban-movie-animation", "douban-movie-suspense"]) for (let page = 1; page <= 25; page++) await h.service.list(board, String(page));
  assert.equal(h.service.failures.size, 256);
});

test("upstream failure serves marked stale cache with safe error and bounded retry cooldown", async () => {
  const h = harness(); await h.service.list("douban-movie-hot"); h.advance(11 * 60000);
  h.setHandler(() => { throw Object.assign(new Error("credential=do-not-leak"), { response: { status: 429 }, config: { headers: { Authorization: "secret" } } }); });
  const stale = await h.service.list("douban-movie-hot"); assert.equal(stale.cache.stale, true); assert.equal(stale.items.length, 1); assert.equal(stale.error.code, "SOURCE_RATE_LIMITED");
  await h.service.list("douban-movie-hot"); assert.equal(h.calls.length, 2); assert.doesNotMatch(JSON.stringify(stale), /secret|credential|Authorization/);
  h.advance(61 * 60000); const expired = await h.service.list("douban-movie-hot"); assert.equal(expired.items.length, 0); assert.equal(expired.cache.stale, false);
});

test("source errors are isolated by board and successful reload clears catalog warning", async () => {
  const h = harness({ handler: () => { throw new Error("raw axios configuration"); } });
  const failed = await h.service.list("douban-movie-hot"); assert.equal(failed.error.code, "SOURCE_UNAVAILABLE");
  assert.equal((await h.service.catalog()).sources[0].status, "temporarily_unavailable");
  h.setHandler(() => ({ subjects: [] })); h.advance(31000);
  await h.service.list("douban-movie-hot"); assert.equal((await h.service.catalog()).sources[0].status, "available");
});

test("legacy Douban route retains old item shape with bounded allowlist parameters", async () => {
  const h = harness(), result = await h.service.legacyDouban({ type: "movie", tag: "热门", page_limit: "50", page_start: "0" });
  assert.equal(result.data[0].id, "1"); assert.equal(result.data[0].rate, "8.3"); assert.equal(result.data[0].is_new, true);
  for (const patch of [{ tag: "http://localhost" }, { page_limit: "500" }, { page_start: "1001" }, { page_limit: ["20"] }]) await assert.rejects(h.service.legacyDouban({ type: "movie", tag: "热门", page_limit: "20", page_start: "0", ...patch }), h.RankingInputError);
  assert.equal(h.calls.length, 1);
});

test("public ranking controller distinguishes invalid parameters and sanitizes unexpected errors", async () => {
  const h = harness(), code = ts.transpileModule(fs.readFileSync(new URL("../src/controllers/mediaRankings.ts", import.meta.url), "utf8"), { compilerOptions: { target: 7, module: 1 } }).outputText, module = { exports: {} };
  vm.runInNewContext(code, { module, exports: module.exports, require(name) { if (name.includes("MediaRankingService")) return h; if (name.includes("ApiResponse")) return { ApiResponse: { success: data => ({ success: true, data }), error: message => ({ success: false, message }) } }; throw new Error(name); } });
  const result = { statusCode: 200, status(value) { this.statusCode = value; return this; }, json(value) { this.body = value; return this; } };
  const controller = new module.exports.MediaRankingController(h.service); await controller.list({ query: { boardId: "invalid" } }, result); assert.equal(result.statusCode, 400);
  const broken = new module.exports.MediaRankingController({ list: async () => { throw new Error("secret-axios-config"); } }); await broken.list({ query: {} }, result);
  assert.equal(result.statusCode, 503); assert.doesNotMatch(JSON.stringify(result.body), /secret|axios/);
});

test("larger pages aggregate native Douban ranges without repeating or omitting entries", async () => {
  const h = harness({ handler: (_url, config) => ({ subjects: Array.from({ length: 20 }, (_, i) => doubanRow(Number(config.params.page_start) + i + 1)) }) });
  const first = await h.service.list("douban-movie-hot", "1", "60"), second = await h.service.list("douban-movie-hot", "2", "60");
  assert.equal(first.items.length, 60); assert.equal(second.items.length, 60); assert.equal(second.items[0].id, "douban:61");
  assert.equal(first.pagination.pageSize, 60); assert.equal(first.pagination.maxPage, 9);
  assert.ok(second.items.every(item => !first.items.some(prior => prior.id === item.id)));
  assert.deepEqual(h.calls.map(call => call.config.params.page_start), [0, 20, 40, 60, 80, 100]);
  const tail = await h.service.list("douban-movie-hot", "9", "60");
  assert.equal(tail.items.length, 20); assert.equal(tail.items[0].id, "douban:481"); assert.equal(tail.pagination.hasNext, false);
});

test("RT larger pages follow genuine 30-item cursors and share native cached pages", async () => {
  const h = harness({ handler: (_url, config) => rtPage(30, true, {}, config.params.after ? Number(Buffer.from(config.params.after, "base64").toString()) + 1 : 0) });
  const first = await h.service.list("rt-tv-popular", 1, 90), second = await h.service.list("rt-tv-popular", 2, 90);
  assert.equal(first.items.length, 90); assert.equal(second.items[0].title, "Fixture & Film 90"); assert.equal(second.items.length, 90);
  assert.ok(second.items.every(item => !first.items.some(prior => prior.id === item.id)));
  const count = h.calls.length; const cached = await h.service.list("rt-tv-popular", 2, 30);
  assert.equal(h.calls.length, count); assert.equal(cached.items[0].title, "Fixture & Film 30"); assert.equal(cached.cache.hit, true);
});

test("TMDB aggregated last page uses actual upstream end and scaled total pages", async () => {
  const h = harness({ key: "fixture-key", handler: (_url, config) => ({ total_pages: 5, total_results: 84, results: Array.from({ length: config.params.page === 5 ? 4 : config.params.page > 5 ? 0 : 20 }, (_, i) => ({ id: (config.params.page - 1) * 20 + i + 1, title: "Film" })) }) });
  const last = await h.service.list("tmdb-movie-popular", 2, 60);
  assert.equal(last.items.length, 24); assert.equal(last.pagination.pageSize, 60); assert.equal(last.pagination.totalPages, 2); assert.equal(last.pagination.total, 84); assert.equal(last.pagination.hasNext, false);
});

test("partial aggregate failures cannot silently skip missing native ranges", async () => {
  const h = harness({ handler: (_url, config) => { if (config.params.page_start === 20) throw new Error("outage"); return { subjects: Array.from({ length: 20 }, (_, i) => doubanRow(config.params.page_start + i + 1)) }; } });
  const result = await h.service.list("douban-movie-hot", 1, 60);
  assert.equal(result.items.length, 0); assert.ok(result.error); assert.equal(result.pagination.hasNext, false); assert.equal(result.cache.fetchedAt, "");
});

test("page-size allowlist and scaled range reject malformed or excessive requests before I/O", async () => {
  const h = harness();
  for (const [board, page, size] of [["douban-movie-hot",1,30],["douban-movie-hot",10,60],["rt-tv-popular",1,25],["rt-tv-popular",5,90],["douban-movie-hot",1,[20]],["douban-movie-hot",1,"020"],["douban-movie-hot",1,1000]]) await assert.rejects(h.service.list(board,page,size), h.RankingInputError);
  assert.equal(h.calls.length + h.settings.length, 0);
});

test("RT transient connection failure retries once with IPv4 and uses only explicit proxy configuration", async () => {
  let attempt = 0; const h = harness({ handler: () => { if (!attempt++) throw Object.assign(new Error("reset"), { code: "ECONNRESET" }); return rtPage(); } });
  const result = await h.service.list("rt-movies-at-home");
  assert.equal(result.items.length, 30); assert.equal(h.calls.length, 2); assert.equal(h.calls[0].config.proxy, false); assert.equal(h.calls[1].config.family, 4);
  const proxied = harness({ proxy: { isProxyEnabled: true, httpProxyHost: "host.docker.internal", httpProxyPort: 7890 }, handler: () => rtPage() });
  await proxied.service.list("rt-movies-at-home");
  assert.equal(proxied.calls[0].config.httpsAgent.fixtureAgent.proxy.host, "host.docker.internal"); assert.equal(proxied.calls[0].config.proxy, false);
});

test("RT DNS and timeout diagnostics are safe and verification failures never trigger retry", async () => {
  for (const [code, expected] of [["EAI_AGAIN","SOURCE_DNS_FAILED"],["ECONNABORTED","SOURCE_TIMEOUT"]]) {
    const h = harness({ handler: () => { throw Object.assign(new Error("secret.proxy.example token=hidden"), { code }); } });
    const result = await h.service.list("rt-tv-popular");
    assert.equal(h.calls.length, 2); assert.equal(result.error.code, expected); assert.match(result.error.message, /host.docker.internal/); assert.doesNotMatch(JSON.stringify(result), /secret.proxy|hidden/);
  }
  for (const status of [403,429]) { const h = harness({ handler: () => { throw { response: { status } }; } }); await h.service.list("rt-tv-popular"); assert.equal(h.calls.length, 1); }
});


test("explicit refresh bypasses failure cooldown while preserving safe stale fallback", async () => {
  const h = harness({ handler: () => { throw new Error("temporary outage"); } });
  await h.service.list("douban-movie-hot"); h.setHandler(() => ({ subjects: [doubanRow(9)] }));
  assert.ok((await h.service.list("douban-movie-hot")).error);
  const fresh = await h.service.list("douban-movie-hot", 1, 20, true);
  assert.equal(fresh.error, undefined); assert.equal(fresh.items[0].id, "douban:9");
  const count = h.calls.length; h.setHandler(() => { throw new Error("again"); });
  const stale = await h.service.list("douban-movie-hot", 1, 20, true);
  assert.equal(h.calls.length, count + 1); assert.equal(stale.cache.stale, true); assert.equal(stale.items[0].id, "douban:9");
});

test("RT safe filtering retains raw slot boundaries before display slicing", async () => {
  for (const size of [20, 40, 100]) {
    const h = harness({ handler: (_url, config) => {
      const start = config.params.after ? Number(Buffer.from(config.params.after, "base64").toString()) + 1 : 0;
      const data = rtPage(30, true, {}, start);
      if (start === 0) data.grid.list[0].mediaUrl = "//unsafe.invalid/private";
      return data;
    } });
    const pages = []; for (let page = 1; page <= 3; page++) pages.push(await h.service.list("rt-movies-at-home", page, size));
    const ids = pages.flatMap(page => page.items.map(item => item.id));
    assert.deepEqual(ids, Array.from({ length: size * 3 - 1 }, (_, i) => "rottentomatoes:/m/fixture_" + (i + 1)));
    assert.equal(new Set(ids).size, ids.length); assert.ok(pages.every(page => !("slots" in page)));
    assert.doesNotMatch(JSON.stringify(pages), /unsafe.invalid/);
  }
});

test("duplicate cards do not shift RT display boundaries or leak native slots", async () => {
  const h = harness({ handler: (_url, config) => {
    const start = config.params.after ? Number(Buffer.from(config.params.after, "base64").toString()) + 1 : 0;
    const data = rtPage(30, true, {}, start); if (start === 0) data.grid.list[2] = data.grid.list[1]; return data;
  } });
  const pages = []; for (let page = 1; page <= 3; page++) pages.push(await h.service.list("rt-tv-popular", page, 20));
  assert.equal(pages[0].items.length, 19);
  assert.deepEqual(Array.from(pages[1].items, item => item.id), Array.from({ length: 20 }, (_, i) => "rottentomatoes:/m/fixture_" + (i + 20)));
  assert.deepEqual(Array.from(pages[2].items, item => item.id), Array.from({ length: 20 }, (_, i) => "rottentomatoes:/m/fixture_" + (i + 40)));
  assert.ok(!("slots" in await h.service.list("rt-tv-popular", 1, 30)));
});

test("Douban safe filtering uses raw native length for continuation instead of truncating aggregation", async () => {
  const h = harness({ handler: (_url, config) => {
    const start = Number(config.params.page_start);
    const subjects = Array.from({ length: 20 }, (_, i) => doubanRow(start + i + 1));
    if (start === 0) subjects[0].url = "javascript:unsafe"; return { subjects };
  } });
  const first = await h.service.list("douban-movie-hot", 1, 40), next = await h.service.list("douban-movie-hot", 2, 40);
  assert.deepEqual(Array.from(first.items, item => item.id), Array.from({ length: 39 }, (_, i) => "douban:" + (i + 2)));
  assert.equal(first.pagination.hasNext, true); assert.equal(next.items[0].id, "douban:41");
  assert.ok(!("slots" in first)); assert.doesNotMatch(JSON.stringify(first), /javascript/);
});

test("TMDB adult and invalid filtering retains native offsets and stays private", async () => {
  const h = harness({ key: "fixture-key", handler: (_url, config) => ({ total_pages: 5, total_results: 100, results: Array.from({ length: 20 }, (_, i) => ({ id: (config.params.page - 1) * 20 + i + 1, title: "Film", adult: config.params.page === 1 && i === 0 })) }) });
  const first = await h.service.list("tmdb-movie-popular", 1, 40), next = await h.service.list("tmdb-movie-popular", 2, 40);
  assert.deepEqual(Array.from(first.items, item => item.id), Array.from({ length: 39 }, (_, i) => "tmdb:movie:" + (i + 2)));
  assert.equal(next.items[0].id, "tmdb:movie:41"); assert.ok(!("slots" in first));
});

test("RT arbitrary display sizes preserve native cursor boundaries across adjacent pages", async () => {
  for (const size of [20,40,100]) {
    const h = harness({ handler: (_url, config) => rtPage(30, true, {}, config.params.after ? Number(Buffer.from(config.params.after, "base64").toString()) + 1 : 0) });
    const pages = []; for (let page = 1; page <= 3; page++) pages.push(await h.service.list("rt-movies-at-home",page,size));
    const ids = pages.flatMap(page => page.items.map(item => item.id));
    assert.equal(ids.length, size * 3); assert.equal(new Set(ids).size, ids.length);
    assert.deepEqual(ids, Array.from({length:size*3},(_,i)=>"rottentomatoes:/m/fixture_"+i));
  }
});
