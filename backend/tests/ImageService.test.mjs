import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import vm from "node:vm";
import { createRequire } from "node:module";

// Exercise the real TypeScript service with in-memory dependencies and no network or DB.
const require = createRequire(import.meta.url);
const frontendRequire = createRequire(new URL("../../frontend/package.json", import.meta.url));
const ts = frontendRequire("typescript");
const source = (name) => fs.readFileSync(new URL(name, import.meta.url), "utf8");
const compile = (input) => ts.transpileModule(input, { compilerOptions: {
  target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS,
  experimentalDecorators: true, esModuleInterop: true,
} }).outputText;
const helperCode = compile(source("../src/utils/posterMatching.ts"));
const serviceCode = compile(source("../src/services/ImageService.ts"));
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const flush = () => new Promise((resolve) => setImmediate(resolve));
const result = (title, path = "/fixture.jpg") => ({ data: { results: [{
  media_type: "tv", name: title, poster_path: path, first_air_date: "2011-01-09", origin_country: ["US"],
}] } });
const axiosError = (status, code = "ERR_BAD_RESPONSE") => ({ isAxiosError: true, code, response: status ? { status } : undefined });

function harness(options = {}) {
  let now = 1_000_000;
  let key = options.key ?? "fixture-key";
  let get = options.get || ((_url, request) => result(request.params.query));
  const requests = [], creates = [], warnings = [], deadlines = [], controllers = [], dnsLookups = [];
  class Clock extends Date { static now() { return now; } }
  const settings = { dataValues: { isProxyEnabled: false }, getDataValue: () => key };
  const axios = {
    create(config) { creates.push(config); return { get: async (url, config) => { requests.push({ url, config }); return get(url, config); } }; },
    isAxiosError: (error) => Boolean(error?.isAxiosError),
  };
  const helpers = { exports: {} };
  vm.runInNewContext(helperCode, { module: helpers, exports: helpers.exports }, { filename: "posterMatching.js" });
  const module = { exports: {} };
  const dependencies = {
    inversify: { injectable: () => () => {} },
    axios, tunnel: { httpsOverHttp: () => ({}) },
    "../models/GlobalSetting": { findOne: async () => settings },
    "../utils/secret": { decryptSecret: (value) => value },
    "../utils/posterMatching": helpers.exports,
    "../utils/logger": { logger: { warn: (...args) => warnings.push(args) } },
    "node:dns/promises": { lookup: async (hostname) => {
      dnsLookups.push(hostname);
      return options.lookup ? options.lookup(hostname) : [{ address: "203.0.113.20" }];
    } },
  };
  vm.runInNewContext(serviceCode, {
    module, exports: module.exports, URL, Date: Clock,
    AbortSignal: { timeout: (ms) => {
      deadlines.push(ms);
      const controller = new AbortController(); controllers.push(controller);
      return controller.signal;
    } },
    require: (name) => dependencies[name] || (name.startsWith("node:") ? require(name) : (() => { throw new Error("Unexpected dependency: " + name); })()),
  }, { filename: "ImageService.js" });
  return { service: new module.exports.ImageService(), requests, creates, warnings, deadlines, dnsLookups,
    advance: (ms) => { now += ms; }, setKey: (value) => { key = value; }, setGet: (value) => { get = value; },
    expireDeadline: () => controllers.at(-1)?.abort(),
  };
}

test("identical normalized resource names share an in-flight external lookup", async () => {
  const response = deferred();
  const h = harness({ get: () => response.promise });
  const first = h.service.searchPoster("无耻之徒(美版) 第六季");
  const second = h.service.searchPoster("无耻之徒(美版) 第十一季");
  await flush();
  assert.equal(h.requests.length, 1);
  response.resolve(result("无耻之徒"));
  assert.equal(await first, "https://image.tmdb.org/t/p/w500/fixture.jpg");
  assert.equal(await second, await first);
});

test("successful matches remain cached and normal API calls use bounded deadlines", async () => {
  const h = harness();
  const first = await h.service.searchPoster("无耻之徒");
  h.advance(60 * 60 * 1000);
  assert.equal(await h.service.searchPoster("无耻之徒"), first);
  assert.equal(h.requests.length, 1);
  assert.equal(h.deadlines[0], 9000);
  assert.equal(h.requests[0].config.timeout, 4000);
  assert.equal(h.creates[0].proxy, false);
});

test("missing key produces no external requests or stale negative cache", async () => {
  const h = harness({ key: "" });
  assert.equal(await h.service.searchPoster("无耻之徒"), null);
  assert.equal(h.requests.length, 0);
  h.setKey("new-fixture-key");
  assert.ok(await h.service.searchPoster("无耻之徒"));
  assert.equal(h.requests.length, 1);
});

test("network failures try the second official API endpoint", async () => {
  const h = harness({ get: (url, request) => {
    if (url.includes("api.tmdb.org")) throw axiosError(undefined, "ETIMEDOUT");
    return result(request.params.query);
  } });
  assert.ok(await h.service.searchPoster("无耻之徒"));
  assert.equal(h.requests.length, 2);
  assert.equal(new URL(h.requests[0].url).hostname, "api.tmdb.org");
  assert.equal(new URL(h.requests[1].url).hostname, "api.themoviedb.org");
  assert.equal(h.warnings.length, 0);
});

test("the total deadline aborts a stalled connection without starting fallback", async () => {
  const h = harness({ get: (_url, request) => new Promise((_resolve, reject) => {
    request.signal.addEventListener("abort", () => reject(axiosError(undefined, "ERR_CANCELED")), { once: true });
  }) });
  const pending = h.service.searchPoster("无耻之徒");
  await flush();
  h.expireDeadline();
  assert.equal(await pending, null);
  assert.equal(h.requests.length, 1);
  assert.equal(h.service.activePosterRequests, 0);
});

test("read access tokens use Bearer headers while API keys use query parameters", async () => {
  const h = harness({ key: "fixture.read.token" });
  assert.ok(await h.service.searchPoster("无耻之徒"));
  assert.equal(h.requests[0].config.headers.Authorization, "Bearer fixture.read.token");
  assert.equal(h.requests[0].config.params.api_key, undefined);
});

for (const status of [401, 403, 429]) test(`${status} avoids fallback and backs off briefly without a long negative cache`, async () => {
  const h = harness({ get: () => { throw axiosError(status); } });
  assert.equal(await h.service.searchPoster("无耻之徒"), null);
  assert.equal(await h.service.searchPoster("星际穿越"), null);
  assert.equal(h.requests.length, 1);
  assert.equal(h.warnings.length, 1);
  assert.equal(h.warnings[0][1].status, status);
  h.advance(60_001);
  h.setGet((_url, request) => result(request.params.query));
  assert.ok(await h.service.searchPoster("无耻之徒"));
  assert.equal(h.requests.length, 2);
});

test("total outage has a short retry cooldown and emits one sanitized warning", async () => {
  const h = harness({ get: () => { throw axiosError(undefined, "ENOTFOUND"); } });
  assert.equal(await h.service.searchPoster("无耻之徒"), null);
  assert.equal(h.requests.length, 2);
  assert.equal(h.warnings.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(h.warnings[0][1])), { category: "network", status: null, retrySeconds: 15 });
  assert.equal(await h.service.searchPoster("另一部电影"), null);
  assert.equal(h.requests.length, 2);
  h.advance(15_001);
  h.setGet((_url, request) => result(request.params.query));
  assert.ok(await h.service.searchPoster("无耻之徒"));
});

test("distinct requests have at most four concurrent upstream lookups", async () => {
  const pending = [];
  let active = 0, peak = 0;
  const h = harness({ get: (_url, request) => {
    const response = deferred(); pending.push({ response, title: request.params.query });
    active++; peak = Math.max(peak, active);
    return response.promise.finally(() => active--);
  } });
  const requests = Array.from({ length: 20 }, (_, index) => h.service.searchPoster("作品" + index));
  await flush();
  assert.equal(h.requests.length, 4);
  assert.equal(peak, 4);
  for (const { response, title } of pending) response.resolve(result(title));
  const values = await Promise.all(requests);
  assert.equal(values.filter(Boolean).length, 4);
  assert.equal(h.service.activePosterRequests, 0);
  assert.ok(await (async () => {
    h.setGet((_url, request) => result(request.params.query));
    return h.service.searchPoster("后续作品");
  })());
});

test("settings refresh prevents old responses from replacing the new generation cache", async () => {
  const old = deferred(), fresh = deferred();
  let count = 0;
  const h = harness({ get: () => (++count === 1 ? old.promise : fresh.promise) });
  const before = h.service.searchPoster("无耻之徒");
  await flush();
  h.setKey("updated-fixture-key");
  await h.service.updateAxiosInstance();
  const after = h.service.searchPoster("无耻之徒");
  await flush();
  assert.equal(h.requests.length, 2);
  old.resolve(result("无耻之徒", "/old.jpg"));
  await before;
  // The old promise's finally must not delete the new in-flight request.
  const shared = h.service.searchPoster("无耻之徒");
  await flush();
  assert.equal(h.requests.length, 2);
  fresh.resolve(result("无耻之徒", "/fresh.jpg"));
  const expected = "https://image.tmdb.org/t/p/w500/fresh.jpg";
  assert.equal(await after, expected);
  assert.equal(await shared, expected);
  assert.equal(await h.service.searchPoster("无耻之徒"), expected);
  assert.equal(h.requests.length, 2);
});

test("old-generation failures cannot put a refreshed configuration into cooldown", async () => {
  const old = deferred();
  const h = harness({ get: () => old.promise });
  const before = h.service.searchPoster("无耻之徒");
  await flush();
  await h.service.updateAxiosInstance();
  old.reject(axiosError(401));
  assert.equal(await before, null);
  assert.equal(h.warnings.length, 0);
  h.setGet((_url, request) => result(request.params.query));
  assert.ok(await h.service.searchPoster("无耻之徒"));
});

const tmdbImage = "https://image.tmdb.org/t/p/w500/fixture.jpg";
const tmdbCdn = "tmdb-image-prod.b-cdn.net";
function imageResponse(status = 200, headers = {}) {
  const response = { status, headers: { "content-type": "image/jpeg", ...headers }, data: { destroyed: false, destroy() { this.destroyed = true; } } };
  return response;
}

test("TMDB image primary success preserves its original host and avoids fallback", async () => {
  const response = imageResponse();
  const h = harness({ get: () => response });
  assert.equal(await h.service.getImages(tmdbImage), response);
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].url, tmdbImage);
  assert.equal(h.requests[0].config.timeout, 5000);
  assert.equal(h.requests[0].config.maxRedirects, 0);
  assert.equal(h.deadlines[0], 12000);
  assert.deepEqual(h.dnsLookups, ["image.tmdb.org"]);
});

for (const failure of [undefined, 502]) test(`TMDB image ${failure || "network"} failure uses a separately validated CDN URL`, async () => {
  const response = imageResponse();
  const h = harness({ get: (url) => {
    if (new URL(url).hostname === "image.tmdb.org") throw axiosError(failure, "ECONNRESET");
    return response;
  } });
  assert.equal(await h.service.getImages(tmdbImage), response);
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[1].url, `https://${tmdbCdn}/t/p/w500/fixture.jpg`);
  assert.deepEqual(h.dnsLookups, ["image.tmdb.org", tmdbCdn]);
  assert.equal(h.requests[0].config.signal, h.requests[1].config.signal);
});

test("TMDB image primary failures cool down for 60 seconds then retry primary", async () => {
  const h = harness({ get: (url) => {
    if (new URL(url).hostname === "image.tmdb.org") throw axiosError(undefined, "ECONNRESET");
    return imageResponse();
  } });
  await h.service.getImages(tmdbImage);
  await h.service.getImages(tmdbImage.replace("fixture", "another"));
  assert.deepEqual(h.requests.map(({ url }) => new URL(url).hostname), ["image.tmdb.org", tmdbCdn, tmdbCdn]);
  h.advance(60_001);
  await h.service.getImages(tmdbImage);
  assert.deepEqual(h.requests.map(({ url }) => new URL(url).hostname), ["image.tmdb.org", tmdbCdn, tmdbCdn, "image.tmdb.org", tmdbCdn]);
  await h.service.updateAxiosInstance();
  await h.service.getImages(tmdbImage);
  assert.equal(new URL(h.requests.at(-2).url).hostname, "image.tmdb.org");
});

for (const status of [400, 401, 403, 404, 429]) test(`TMDB image ${status} response does not switch domains`, async () => {
  const error = axiosError(status);
  const h = harness({ get: () => { throw error; } });
  await assert.rejects(h.service.getImages(tmdbImage), (failure) => failure === error);
  assert.equal(h.requests.length, 1);
});

test("non-TMDB images do not use the TMDB CDN fallback", async () => {
  const h = harness({ get: () => { throw axiosError(undefined, "ECONNRESET"); } });
  for (const url of [
    "https://img.example.com/fixture.jpg",
    "https://image.tmdb.org/unrelated/fixture.jpg",
    tmdbImage + "?custom=1",
    "http://image.tmdb.org/t/p/w500/fixture.jpg",
  ]) {
    const before = h.requests.length;
    await assert.rejects(h.service.getImages(url));
    assert.equal(h.requests.length, before + 1);
  }
  assert.ok(h.requests.every(({ url }) => new URL(url).hostname !== tmdbCdn));
});

test("private literal and private DNS image URLs are rejected before any HTTP request", async () => {
  const h = harness({ lookup: () => [{ address: "10.1.2.3" }] });
  for (const url of [
    "http://127.0.0.1/secret.jpg", "http://192.168.1.10/secret.jpg",
    "http://[::1]/secret.jpg", "http://localhost/secret.jpg", tmdbImage,
  ]) await assert.rejects(h.service.getImages(url), /本地网络/);
  assert.equal(h.requests.length, 0);
  assert.equal(h.creates.length, 0);
});

test("mixed public/private DNS answers are rejected before any HTTP request", async () => {
  const h = harness({ lookup: () => [{ address: "203.0.113.20" }, { address: "10.1.2.3" }] });
  await assert.rejects(h.service.getImages(tmdbImage), /本地网络/);
  assert.equal(h.requests.length, 0);
});

test("CDN fallback resolving privately is rejected without contacting it", async () => {
  const h = harness({
    lookup: (hostname) => [{ address: hostname === tmdbCdn ? "10.1.2.3" : "203.0.113.20" }],
    get: () => { throw axiosError(undefined, "ECONNRESET"); },
  });
  await assert.rejects(h.service.getImages(tmdbImage), /本地网络/);
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.dnsLookups, ["image.tmdb.org", tmdbCdn]);
});

test("cross-host redirects are revalidated and private redirects are never contacted", async () => {
  const redirect = imageResponse(302, { location: "http://10.1.2.3/private.jpg" });
  const h = harness({ get: () => redirect });
  await assert.rejects(h.service.getImages("https://img.example.com/fixture.jpg"), /本地网络/);
  assert.equal(h.requests.length, 1);
  assert.equal(redirect.data.destroyed, true);
  const publicRedirect = imageResponse(302, { location: "https://other.example.com/fixture.jpg" });
  const response = imageResponse();
  h.setGet((url) => new URL(url).hostname === "img.example.com" ? publicRedirect : response);
  assert.equal(await h.service.getImages("https://img.example.com/fixture.jpg"), response);
  assert.ok(h.dnsLookups.includes("other.example.com"));
  assert.equal(h.requests.at(-1).config.headers.Referer, "https://other.example.com");
});

test("private redirects from the TMDB CDN are rejected as well", async () => {
  const redirect = imageResponse(302, { location: "http://192.168.1.10/private.jpg" });
  const h = harness({ get: (url) => {
    if (new URL(url).hostname === "image.tmdb.org") throw axiosError(undefined, "ECONNRESET");
    return redirect;
  } });
  await assert.rejects(h.service.getImages(tmdbImage), /本地网络/);
  assert.equal(h.requests.length, 2);
  assert.equal(redirect.data.destroyed, true);
  assert.ok(h.requests.every(({ url }) => !url.includes("192.168.1.10")));
});

test("TMDB image total deadline cancels a stalled primary without fallback", async () => {
  const h = harness({ get: (_url, request) => new Promise((_resolve, reject) => {
    request.signal.addEventListener("abort", () => reject(axiosError(undefined, "ERR_CANCELED")), { once: true });
  }) });
  const pending = h.service.getImages(tmdbImage);
  await flush();
  h.expireDeadline();
  await assert.rejects(pending);
  assert.equal(h.requests.length, 1);
});
