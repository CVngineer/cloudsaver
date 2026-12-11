import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import vm from "node:vm";
import { createRequire } from "node:module";
import crypto from "node:crypto";

const frontendRequire = createRequire(new URL("../../frontend/package.json", import.meta.url));
const ts = frontendRequire("typescript");
const magnet = "magnet:?xt=urn:btih:948AAAE797D94AA4CE6136790D56AC1BFD5128B6";

function loadModule(relative, dependencies) {
  const source = fs.readFileSync(new URL(relative, import.meta.url), "utf8");
  const code = ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, esModuleInterop: true,
  } }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module, exports: module.exports, URL, URLSearchParams, Buffer,
    require: (name) => {
      if (!(name in dependencies)) throw new Error("Unexpected dependency: " + name);
      return dependencies[name];
    },
  }, { filename: relative });
  return module.exports;
}

function harness(options = {}) {
  const queries = [], decrypted = [], requests = [], instances = [];
  const codecModule = loadModule("../src/services/quark/QuarkWgCodec.ts", { crypto });
  const adapterModule = loadModule("../src/services/quark/QuarkOfflineAdapter.ts", {
    "./QuarkWgCodec": codecModule,
    axios: { request: async (config) => {
      requests.push(config);
      if (options.requestFailure) throw Object.assign(new Error("Cookie: provider-secret-token"), { config });
      return { status: options.httpStatus ?? 200, data: options.providerBody ?? { status: 200, code: 0, data: {
        finished: true, token: "provider-secret-token", title: "Fixture resource", total_size: 11,
        files: [{ file_no: 0, file_name: "episode.mkv", path: "/Series", size: 11 }],
        cookie: "must-not-copy",
      } } };
    } },
  });
  const originalAdapter = adapterModule.QuarkOfflineAdapter;
  class ObservedAdapter extends originalAdapter {
    constructor(config) { super(config); instances.push({ adapter: this, cookie: config.cookie }); }
  }
  const adapterDependency = { ...adapterModule, QuarkOfflineAdapter: ObservedAdapter };
  const serviceModule = loadModule("../src/services/QuarkOfflineService.ts", {
    "../models/UserSetting": { __esModule: true, default: { findOne: async (query) => {
      queries.push({ model: "personal", ...query });
      if (options.lookupFailure) throw new Error("database credentials cookie=secret");
      return { quarkCookie: options.personal?.[query.where.userId] };
    } } },
    "../models/GlobalSetting": { __esModule: true, default: { findOne: async (query) => {
      queries.push({ model: "global", ...query });
      return { quarkCookie: options.global };
    } } },
    "../utils/secret": { decryptSecret: (value) => {
      decrypted.push(value);
      if (options.decryptFailure) throw new Error("jwt-secret=value cookie=secret");
      return "decrypted-" + value;
    } },
    "./quark/QuarkOfflineAdapter": adapterDependency,
    "node:crypto": { randomUUID: crypto.randomUUID },
  });
  const controllerModule = loadModule("../src/controllers/quarkOffline.ts", {
    "../services/QuarkOfflineService": serviceModule,
    "../services/quark/QuarkOfflineAdapter": adapterDependency,
    "../services/QuarkOfflineJobService": { OfflineJobError: class extends Error {} },
    "../services/quarkOfflineRuntime": {},
  });
  const service = new serviceModule.QuarkOfflineService(options.now ? { now: options.now } : {});
  return { service, controller: new controllerModule.QuarkOfflineController(service), queries, decrypted, requests, instances, ...adapterModule, ...serviceModule };
}

function response() {
  return { statusCode: 200, body: undefined, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
}

test("offline adapters resolve personal accounts separately and do not retain a current user", async () => {
  const h = harness({ personal: { alice: "enc-alice", bob: "enc-bob" }, global: "enc-global" });
  const [alice, bob] = await Promise.all([h.service.createForUser("alice"), h.service.createForUser("bob")]);
  assert.notEqual(alice, bob);
  assert.deepEqual(h.instances.map((i) => i.cookie).sort(), ["decrypted-enc-alice", "decrypted-enc-bob"]);
  assert.equal(h.queries.filter((q) => q.model === "global").length, 0);
  assert.deepEqual(h.queries.map((q) => [...q.attributes]), [["quarkCookie"], ["quarkCookie"]]);
  assert.equal(h.requests.length, 0);
});

test("missing personal Cookie falls back to global for the authenticated user only", async () => {
  const h = harness({ global: "enc-global" });
  await h.service.createForUser("alice");
  assert.deepEqual(h.decrypted, ["enc-global"]);
  assert.equal(h.queries[0].where.userId, "alice");
  assert.deepEqual(h.queries.map((q) => q.model), ["personal", "global"]);
});

test("capabilities reveal configuration presence without decrypting credentials or network", async () => {
  const h = harness({ personal: { alice: "enc-alice" } });
  const caps = await h.service.getCapabilities("alice");
  assert.equal(caps.cookieConfigured, true);
  assert.equal(caps.parse, true);
  assert.equal(caps.selectFiles, true);
  assert.equal(caps.submit, true);
  assert.equal(caps.poll, true);
  assert.equal(caps.reason, undefined);
  assert.equal(h.instances.length, 0);
  assert.equal(h.decrypted.length, 0);
  assert.equal(h.requests.length, 0);
  assert.doesNotMatch(JSON.stringify(caps), /enc-alice/);
  assert.equal((await harness().service.getCapabilities("alice")).cookieConfigured, false);
});

test("unauthenticated callers never query credentials or see capability information", async () => {
  const h = harness({ global: "enc-global" });
  for (const run of [() => h.service.createForUser(undefined), () => h.service.getCapabilities(undefined), () => h.service.parseForUser(undefined, magnet)]) {
    await assert.rejects(run(), (error) => error.code === "AUTH_REQUIRED");
  }
  const res = response();
  await h.controller.capabilities({}, res);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, "AUTH_REQUIRED");
  const parseRes = response();
  await h.controller.parse({ body: { magnet, cookie: "injected" } }, parseRes);
  assert.equal(parseRes.statusCode, 401);
  assert.equal(parseRes.body.code, "AUTH_REQUIRED");
  assert.equal(h.queries.length, 0);
  assert.equal(h.requests.length, 0);
});

test("parse validates input before account access and never accepts client hosts or Cookies", async () => {
  const h = harness({ personal: { alice: "enc-alice" } });
  const invalid = response();
  await h.controller.parse({ user: { userId: "alice" }, body: { magnet: [magnet], cookie: "injected", baseURL: "https://evil.invalid" } }, invalid);
  assert.equal(invalid.statusCode, 400);
  assert.equal(h.queries.length, 0);
  const valid = response();
  await h.controller.parse({ user: { userId: "alice" }, body: { magnet, cookie: "injected", baseURL: "https://evil.invalid" } }, valid);
  assert.equal(valid.statusCode, 200);
  assert.equal(typeof valid.body.data.previewId, "string");
  assert.deepEqual(h.decrypted, ["enc-alice"]);
  assert.equal(h.requests.length, 1);
  assert.equal(new URL(h.requests[0].url).hostname, "drive-pc.quark.cn");
  assert.equal(h.requests[0].headers.Cookie, "decrypted-enc-alice");
  assert.equal(h.requests[0].maxRedirects, 0);
  assert.doesNotMatch(JSON.stringify(valid.body), /enc-alice|injected|evil|provider-secret-token|must-not-copy/);
});

test("missing or unreadable account receives fixed configuration errors", async () => {
  const missing = harness();
  const missingRes = response();
  await missing.controller.parse({ user: { userId: "alice" }, body: { magnet } }, missingRes);
  assert.equal(missingRes.statusCode, 409);
  assert.equal(missingRes.body.code, "ACCOUNT_REQUIRED");
  const unreadable = harness({ personal: { alice: "enc-alice" }, decryptFailure: true });
  const unreadableRes = response();
  await unreadable.controller.parse({ user: { userId: "alice" }, body: { magnet } }, unreadableRes);
  assert.equal(unreadableRes.statusCode, 409);
  assert.equal(unreadableRes.body.code, "ACCOUNT_UNAVAILABLE");
  assert.doesNotMatch(JSON.stringify(unreadableRes.body), /enc-alice|jwt-secret|cookie=secret/);
});

test("database and unexpected errors do not leak messages or causes", async () => {
  const h = harness({ lookupFailure: true });
  const res = response();
  await h.controller.capabilities({ user: { userId: "alice" } }, res);
  assert.equal(res.statusCode, 500);
  assert.equal(res.body.code, "OFFLINE_SERVICE_ERROR");
  assert.doesNotMatch(JSON.stringify(res.body), /credentials|cookie=secret/);
  h.service.parseForUser = async () => { throw { code: "CAPABILITY_UNVERIFIED", message: "Cookie: super-secret", config: { headers: { cookie: "secret" } } }; };
  const unexpected = response();
  await h.controller.parse({ user: { userId: "alice" }, body: { magnet } }, unexpected);
  assert.equal(unexpected.statusCode, 500);
  assert.doesNotMatch(JSON.stringify(unexpected.body), /super-secret|headers/);
});

test("successful parses return an explicit client whitelist without the provider token", async () => {
  const now = Date.UTC(2026, 10, 14, 1, 2, 3);
  const h = harness({ personal: { alice: "enc-alice" }, now: () => now });
  const preview = await h.service.parseForUser("alice", magnet);
  assert.deepEqual(Object.keys(preview).sort(), ["expiresAt", "files", "infoHash", "previewId", "title", "totalSize"]);
  assert.equal(Object.prototype.hasOwnProperty.call(preview, "providerToken"), false);
  assert.equal(preview.infoHash, "948AAAE797D94AA4CE6136790D56AC1BFD5128B6");
  assert.equal(preview.title, "Fixture resource");
  assert.equal(preview.totalSize, 11);
  assert.equal(preview.expiresAt, new Date(now + 600000).toISOString());
  assert.deepEqual(JSON.parse(JSON.stringify(preview.files)), [{ id: "0", parentId: null, name: "episode.mkv", path: "Series/episode.mkv", kind: "file", size: 11 }]);
  assert.match(preview.previewId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.equal(Object.isFrozen(preview), true);
  assert.equal(Object.isFrozen(preview.files), true);
  assert.equal(Object.isFrozen(preview.files[0]), true);
  assert.doesNotMatch(JSON.stringify(preview), /providerToken|provider-secret-token|must-not-copy|enc-alice/);
  assert.doesNotMatch(JSON.stringify(h.service), /providerToken|provider-secret-token|enc-alice/);
});

test("internal preview tokens are readonly and isolated to the authenticated owner", async () => {
  const h = harness({ global: "enc-global" });
  const preview = await h.service.parseForUser("alice", magnet);
  const context = h.service.resolvePreviewForUser("alice", preview.previewId);
  assert.equal(context.providerToken, "provider-secret-token");
  const descriptor = Object.getOwnPropertyDescriptor(context, "providerToken");
  assert.equal(descriptor.enumerable, false);
  assert.equal(descriptor.writable, false);
  assert.equal(descriptor.configurable, false);
  assert.equal(Object.isFrozen(context), true);
  assert.doesNotMatch(JSON.stringify(context), /providerToken|provider-secret-token/);
  assert.throws(() => { context.files[0].id = "attacker-selection"; }, TypeError);
  for (const id of [preview.previewId, crypto.randomUUID(), "invalid", undefined, { previewId: preview.previewId }]) {
    assert.throws(() => h.service.resolvePreviewForUser("bob", id), (error) => error.code === "PREVIEW_UNAVAILABLE");
  }
  assert.throws(() => h.service.resolvePreviewForUser(undefined, preview.previewId), (error) => error.code === "AUTH_REQUIRED");
  assert.equal(h.service.resolvePreviewForUser("alice", preview.previewId).providerToken, "provider-secret-token");
});

test("preview handles expire at ten minutes and access does not extend their lifetime", async () => {
  let now = Date.UTC(2026, 10, 14);
  const h = harness({ global: "enc-global", now: () => now });
  const preview = await h.service.parseForUser("alice", magnet);
  now += 599999;
  assert.equal(h.service.resolvePreviewForUser("alice", preview.previewId).previewId, preview.previewId);
  now += 1;
  assert.throws(() => h.service.resolvePreviewForUser("alice", preview.previewId), (error) => error.code === "PREVIEW_UNAVAILABLE");
  const replacement = await h.service.parseForUser("alice", magnet);
  assert.equal(h.service.resolvePreviewForUser("alice", replacement.previewId).previewId, replacement.previewId);
});

test("each user retains only the five newest previews without evicting another user's preview", async () => {
  const h = harness({ global: "enc-global" });
  const bob = await h.service.parseForUser("bob", magnet);
  const previews = [];
  for (let index = 0; index < 6; index += 1) previews.push(await h.service.parseForUser("alice", magnet));
  assert.throws(() => h.service.resolvePreviewForUser("alice", previews[0].previewId), (error) => error.code === "PREVIEW_UNAVAILABLE");
  for (const preview of previews.slice(1)) assert.equal(h.service.resolvePreviewForUser("alice", preview.previewId).previewId, preview.previewId);
  assert.equal(h.service.resolvePreviewForUser("bob", bob.previewId).previewId, bob.previewId);
});

test("global preview storage evicts the oldest entry after one hundred previews", async () => {
  const h = harness({ global: "enc-global" });
  const previews = [];
  for (let index = 0; index < 101; index += 1) previews.push(await h.service.parseForUser(`user-${index}`, magnet));
  assert.throws(() => h.service.resolvePreviewForUser("user-0", previews[0].previewId), (error) => error.code === "PREVIEW_UNAVAILABLE");
  for (let index = 1; index < previews.length; index += 1) assert.equal(h.service.resolvePreviewForUser(`user-${index}`, previews[index].previewId).previewId, previews[index].previewId);
});

test("concurrent requests preserve the per-user preview bound", async () => {
  const h = harness({ global: "enc-global" });
  const previews = await Promise.all(Array.from({ length: 12 }, () => h.service.parseForUser("alice", magnet)));
  let retained = 0;
  for (const preview of previews) {
    try { h.service.resolvePreviewForUser("alice", preview.previewId); retained += 1; }
    catch (error) { assert.equal(error.code, "PREVIEW_UNAVAILABLE"); }
  }
  assert.equal(retained, 5);
});

test("unfinished parses return 202 with a retry hint and no preview data", async () => {
  const h = harness({ global: "enc-global", providerBody: { status: 200, code: 0, data: { finished: false, token: "unfinished-secret-token" } } });
  const res = response();
  await h.controller.parse({ user: { userId: "alice" }, body: { magnet } }, res);
  assert.equal(res.statusCode, 202);
  assert.equal(res.body.code, "PARSING_NOT_FINISHED");
  assert.equal(res.body.retryAfterSeconds, 2);
  assert.equal(Object.prototype.hasOwnProperty.call(res.body, "data"), false);
  assert.doesNotMatch(JSON.stringify(res.body), /unfinished-secret-token|providerToken/);
});

test("upstream rejection, invalid resource metadata, and network failures have safe 502 responses", async () => {
  for (const [options, code] of [
    [{ httpStatus: 403, providerBody: { message: "Cookie: leaked-secret" } }, "UPSTREAM_REJECTED"],
    [{ providerBody: { status: 200, code: 0, data: { finished: true, token: "leaked-secret", files: [] } } }, "INVALID_UPSTREAM_RESPONSE"],
    [{ requestFailure: true }, "UPSTREAM_UNAVAILABLE"],
  ]) {
    const h = harness({ global: "enc-global", ...options });
    const res = response();
    await h.controller.parse({ user: { userId: "alice" }, body: { magnet } }, res);
    assert.equal(res.statusCode, 502);
    assert.equal(res.body.code, code);
    assert.equal(res.body.data, undefined);
    assert.doesNotMatch(JSON.stringify(res.body), /leaked-secret|Cookie|enc-global|provider-secret-token|headers/);
  }
});

test("routes register only capability and parse endpoints for offline support", () => {
  const routes = fs.readFileSync(new URL("../src/routes/api.ts", import.meta.url), "utf8");
  assert.match(routes, /router\.get\("\/quark\/offline\/capabilities"/);
  assert.match(routes, /router\.post\("\/quark\/offline\/parse"/);
  assert.doesNotMatch(routes, /router\.(?:get|post)\("\/quark\/offline\/(?:submit|poll)"/);
});
