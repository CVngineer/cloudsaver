import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import vm from "node:vm";
import crypto from "node:crypto";
import { createRequire } from "node:module";

const frontendRequire = createRequire(new URL("../../frontend/package.json", import.meta.url));
const ts = frontendRequire("typescript");
const codecSource = fs.readFileSync(new URL("../src/services/quark/QuarkWgCodec.ts", import.meta.url), "utf8");
const codecCode = ts.transpileModule(codecSource, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText;
const codecModule = { exports: {} };
vm.runInNewContext(codecCode, { module: codecModule, exports: codecModule.exports, Buffer, require: (name) => {
  if (name === "crypto") return crypto;
  throw new Error("Unexpected codec dependency: " + name);
} });
const source = fs.readFileSync(new URL("../src/services/quark/QuarkOfflineAdapter.ts", import.meta.url), "utf8");
const code = ts.transpileModule(source, { compilerOptions: {
  target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, esModuleInterop: true,
} }).outputText;
const module = { exports: {} };
vm.runInNewContext(code, {
  module, exports: module.exports, URL, URLSearchParams,
  require: (name) => {
    if (name === "axios") return { request: () => { throw new Error("Unexpected real HTTP request"); } };
    if (name === "./QuarkWgCodec") return codecModule.exports;
    throw new Error("Unexpected dependency: " + name);
  },
}, { filename: "QuarkOfflineAdapter.js" });
const { QuarkOfflineAdapter, QuarkOfflineError, normalizeMagnet, getQuarkOfflineCapabilities } = module.exports;
const hash = "948AAAE797D94AA4CE6136790D56AC1BFD5128B6";
const magnet = `magnet:?xt=urn:btih:${hash}`;
const clean = (value) => JSON.parse(JSON.stringify(value));

function harness(responses = []) {
  const requests = [];
  const transport = { request: async (request) => {
    requests.push(request);
    const next = responses.shift();
    if (next instanceof Error) throw next;
    if (!next) throw new Error("No test response configured");
    return next;
  } };
  const adapter = new QuarkOfflineAdapter({ cookie: "credential-for-test", transport });
  return { adapter, requests, transport };
}

const accountOk = () => ({ status: 200, data: { status: 200, code: 0, data: { list: [{ file_name: "private-name", fid: "private-fid" }] } } });
const responseOk = () => ({ status: 200, data: { status: 200, code: 0, data: {} } });

test("normalizes the supplied 40-digit BTIH without accessing any network", () => {
  assert.deepEqual(clean(normalizeMagnet(magnet.toLowerCase())), { infoHash: hash, canonicalUri: magnet });
  assert.equal(normalizeMagnet(` MAGNET:?XT=URN:BTIH:${hash} `).infoHash, hash);
});

test("normalizes 32-character Base32 BTIH to 40 hexadecimal digits", () => {
  assert.equal(normalizeMagnet(`magnet:?xt=urn:btih:${"A".repeat(32)}`).infoHash, "0".repeat(40));
  assert.equal(normalizeMagnet(`magnet:?xt=urn:btih:${"7".repeat(32)}`).infoHash, "F".repeat(40));
});

test("keeps a display name locally and excludes tracker URLs from canonical requests", () => {
  const result = normalizeMagnet(`${magnet}&dn=${encodeURIComponent("测试 Show")}&tr=${encodeURIComponent("http://127.0.0.1/private")}`);
  assert.equal(result.displayName, "测试 Show");
  assert.equal(result.canonicalUri, magnet);
  assert.equal(Object.isFrozen(result), true);
});

test("rejects malformed, duplicate, unsupported, ambiguous, and excessively long inputs", () => {
  const invalid = [
    null, undefined, {}, "", hash, "https://example.test/file.torrent",
    "magnet:?dn=missing-hash", "magnet://?xt=urn:btih:" + hash,
    "magnet:?xt=urn:btmh:1220" + "a".repeat(64),
    "magnet:?xt=urn:btih:" + "a".repeat(39),
    `${magnet}&xt=urn:btih:${hash}`, `${magnet}&XT=urn:btih:${"0".repeat(40)}`,
    `${magnet}#fragment`, `${magnet}&dn=%zz`, `${magnet}&dn=%C0%AF`,
    `${magnet}&dn=${"a".repeat(513)}`, `${magnet}&dn=x&dn=y`,
    `${magnet}&${"a".repeat(8192)}`, `${magnet}${"&x=1".repeat(64)}`,
    `magnet:?xt=urn:btih:${"0".repeat(31)}1`,
  ];
  for (const input of invalid) assert.throws(() => normalizeMagnet(input), (error) => error instanceof QuarkOfflineError && error.code === "INVALID_MAGNET", String(input).slice(0, 100));
});

test("rejects literal and percent-encoded control characters", () => {
  for (const suffix of ["\n", "\r", "\t", "\0", "&dn=%0A", "&dn=%00", "&dn=%C2%85", "&dn=%E2%80%A8"]) {
    assert.throws(() => normalizeMagnet(magnet + suffix), (error) => error.code === "INVALID_MAGNET");
  }
});

test("rejects empty or header-injecting credentials and keeps credentials private", () => {
  for (const cookie of ["", "  ", "a=b\r\nX-Test: y"]) {
    assert.throws(() => new QuarkOfflineAdapter({ cookie }), (error) => error.code === "ACCOUNT_REQUIRED");
  }
  const { adapter } = harness();
  assert.equal(JSON.stringify(adapter), "{}");
  assert.equal("setCookie" in adapter, false);
});

test("capabilities require no cookie and are immutable", () => {
  const capabilities = getQuarkOfflineCapabilities();
  assert.equal(Object.isFrozen(capabilities), true);
  assert.deepEqual(clean(capabilities), { readOnlyProbe: true, parse: true, selectFiles: true, submit: true, poll: true });
});

test("client preview IDs are not provider tokens and malformed requests fail locally", async () => {
  const h = harness();
  await assert.rejects(h.adapter.submit({ previewId: "fake", selectedFileIds: ["fake"], targetFolderId: "0" }), (error) => error.code === "INVALID_SUBMIT_REQUEST");
  await assert.rejects(h.adapter.poll("invalid task id"), (error) => error.code === "INVALID_TASK_ID");
  await assert.rejects(h.adapter.parse("invalid"), (error) => error.code === "INVALID_MAGNET");
  assert.equal(h.requests.length, 0);
});

test("read-only probe validates the authenticated account before candidate endpoints", async () => {
  const h = harness([accountOk(), responseOk(), responseOk(), { status: 404, data: "private error" }]);
  const report = await h.adapter.probeReadOnly();
  assert.equal(report.account.outcome, "confirmed");
  assert.equal(report.config.outcome, "responded");
  assert.equal(report.targetDir.outcome, "responded");
  assert.equal(report.offlineList.outcome, "not_found");
  assert.equal(report.targetDir.evidence, "first-party-bundle");
  assert.equal(report.offlineList.evidence, "first-party-bundle");
  assert.equal(h.requests.length, 4);
  assert.equal(h.requests[0].url.startsWith("https://drive-h.quark.cn/1/clouddrive/file/sort?"), true);
  for (const request of h.requests) {
    assert.equal(request.method, "GET");
    assert.equal(request.maxRedirects, 0);
    assert.equal(request.timeout, 15000);
    assert.equal(request.headers.Cookie, "credential-for-test");
    assert.equal(["drive-h.quark.cn", "drive-pc.quark.cn"].includes(new URL(request.url).hostname), true);
    assert.equal("data" in request, false);
  }
  const serialized = JSON.stringify(report);
  for (const secret of ["credential-for-test", "private-name", "private-fid", "private error"]) assert.equal(serialized.includes(secret), false);
});

test("account rejection stops probing and does not mistake public config for authentication", async () => {
  for (const response of [
    { status: 401, data: {} }, { status: 403, data: {} },
    { status: 200, data: { status: 200, data: {} } },
    { status: 200, data: { status: 401, code: 31001, data: { list: [] } } },
    { status: 200, data: "<html>private body</html>" },
  ]) {
    const h = harness([response]);
    const result = await h.adapter.probeReadOnly();
    assert.notEqual(result.account.outcome, "confirmed");
    assert.equal(result.config, undefined);
    assert.equal(result.targetDir, undefined);
    assert.equal(result.offlineList, undefined);
    assert.equal(h.requests.length, 1);
  }
});

test("sanitized schemas exclude arbitrary keys, filenames, IDs, and response messages", async () => {
  const sensitive = "DO_NOT_LEAK_cookie_name_fid_message";
  const body = { status: 200, code: 0, message: sensitive, [sensitive]: 1, data: {
    [sensitive]: sensitive, list: [{ name: sensitive }], task_list: [{ token: sensitive }],
    task_id: sensitive, total: 123, token: sensitive,
  } };
  const h = harness([accountOk(), { status: 200, data: body }, responseOk(), responseOk()]);
  const report = await h.adapter.probeReadOnly();
  assert.equal(JSON.stringify(report).includes(sensitive), false);
  assert.deepEqual(clean(report.config.schema.knownDataFields), [
    { name: "list", type: "array" }, { name: "task_list", type: "array" },
    { name: "total", type: "number" }, { name: "task_id", type: "string" },
  ]);
  assert.equal(report.config.schema.listCount, 1);
  assert.equal(report.config.schema.taskListCount, 1);
});

test("Axios errors are replaced with safe outcomes and never serialized or rethrown", async () => {
  for (const [code, outcome] of [["ECONNABORTED", "timeout"], ["ETIMEDOUT", "timeout"], ["ECONNRESET", "network_error"]]) {
    const error = Object.assign(new Error("secret-cookie-and-url"), { code, config: { headers: { Cookie: "secret-cookie-and-url" } } });
    const h = harness([error]);
    const result = await h.adapter.probeReadOnly();
    assert.equal(result.account.outcome, outcome);
    assert.equal(JSON.stringify(result).includes("secret-cookie"), false);
    assert.equal(h.requests.length, 1);
  }
});

test("per-instance immutable credentials cannot leak across concurrent accounts", async () => {
  const requests = [];
  const transport = { request: async (request) => { requests.push(request); await Promise.resolve(); return { status: 401, data: {} }; } };
  const first = new QuarkOfflineAdapter({ cookie: "account-a", transport });
  const second = new QuarkOfflineAdapter({ cookie: "account-b", transport });
  await Promise.all([first.probeReadOnly(), second.probeReadOnly()]);
  assert.deepEqual(requests.map((request) => request.headers.Cookie), ["account-a", "account-b"]);
});

test("HTTP redirects, forbidden responses, method errors, and throttling remain distinct", async () => {
  for (const [status, outcome] of [[302, "rejected"], [403, "forbidden"], [404, "not_found"], [405, "method_not_allowed"], [429, "rate_limited"]]) {
    const h = harness([accountOk(), responseOk(), { status, data: { message: "secret" } }, responseOk()]);
    const result = await h.adapter.probeReadOnly();
    assert.equal(result.targetDir.outcome, outcome);
    assert.equal(result.targetDir.httpStatus, status);
  }
});
