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
const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText;
const module = { exports: {} };
vm.runInNewContext(code, {
  module, exports: module.exports, URL, URLSearchParams, Buffer,
  require: (name) => {
    if (name === "axios") return { request: () => { throw new Error("Real network disabled"); } };
    if (name === "crypto") return crypto;
    if (name === "./QuarkWgCodec") return codecModule.exports;
    throw new Error("Unexpected dependency: " + name);
  },
});
const { QuarkOfflineAdapter } = module.exports;
const hash = "948AAAE797D94AA4CE6136790D56AC1BFD5128B6";
const magnet = `magnet:?xt=urn:btih:${hash}`;
const accountOk = () => ({ status: 200, data: { status: 200, code: 0, data: { list: [] } } });
const parseOk = () => ({ status: 200, data: { status: 200, code: 0, data: { token: "secret-token", finished: true, title: "secret-title", total_size: 123, files: [{ file_no: 1, file_name: "secret-file", path: "secret-path", size: 123 }] } } });
const clean = (value) => JSON.parse(JSON.stringify(value));
const payload = () => ({
  url: magnet, parse_mode: 0, cookie: "", entry: "download",
  req_info: { method: "", body: "", is_multipart: false },
  conflict_mode: 4, auto_download: false,
});
const encodedFixture = "NelrSmzRK67ngUKduUm9tnLymKixHWKssp6Cy5fOr9oE1TSXm3jQJ6VnrftMcFV4TIdaqYpq/BtbHOxl2U0Di3q2YyB+PL3819pd7TSwDITjWekJcM0wNQAUBfzlbXAckls+Sd+Gao2UJEl8jZo/1hc1ew5aCRgFiZJeDgOWn+luKorAgFpM9Hkth0EJ9Y7bFe7nOphnKcvFy9yg8J9i3XO4HwTkJmxG1f5Ct56u8VHAShYvMJT9+WomUJRl87EKiEIHZUSYJiBZE4ghHgWiKMQNaMZN17t80zWjlcTihHPQKw==";

function harness(responses = [accountOk(), parseOk()]) {
  const requests = [];
  const adapter = new QuarkOfflineAdapter({ cookie: "private-account-cookie", transport: { request: async (config) => {
    requests.push(config);
    const next = responses.shift();
    if (next instanceof Error) throw next;
    if (!next) throw new Error("Unexpected additional request");
    return next;
  } } });
  return { adapter, requests };
}

test("JSON compatibility probe makes one fixed parse POST after account confirmation", async () => {
  const h = harness();
  const result = await h.adapter.probeParseCompatibility(`${magnet.toLowerCase()}&tr=http%3A%2F%2Flocalhost%2Fsecret&dn=private-name`);
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[0].method, "GET");
  const post = h.requests[1];
  assert.equal(post.method, "POST");
  assert.equal(post.url, "https://drive-pc.quark.cn/1/clouddrive/offline/download/parse?api_ver=2&pr=ucpro&fr=pc&sys=win32&uc_param_str=");
  assert.deepEqual(clean(post.data), payload());
  assert.equal(post.data.auto_download, false);
  assert.equal(post.headers["Content-Type"], "application/json");
  assert.equal(post.headers.Cookie, "private-account-cookie");
  assert.equal(post.headers["X-U-Content-Encoding"], undefined);
  assert.equal(post.maxRedirects, 0);
  assert.equal(post.timeout, 30000);
  assert.equal(post.transformRequest, undefined);
  assert.equal(result.parse.encoding, "json");
  assert.equal(result.parse.outcome, "responded");
  assert.equal(result.parse.schema.hasToken, true);
  assert.equal(result.parse.schema.filesCount, 1);
  assert.equal(h.adapter.getCapabilities().parse, true);
});

test("experimental WSG candidate matches deterministic framing and remains diagnostic only", async () => {
  const h = harness();
  const result = await h.adapter.probeParseCompatibility(magnet, "experimental-wsg-13801");
  const post = h.requests[1];
  assert.equal(post.data, encodedFixture);
  assert.equal(post.headers["X-U-Content-Encoding"], "wg");
  assert.equal(post.transformRequest.length, 1);
  assert.equal(post.transformRequest[0](post.data), encodedFixture);
  const framed = Buffer.from(post.data, "base64");
  assert.equal(framed.readUInt16BE(0), 13801);
  const key = Buffer.from("2106f55fd41e800c", "ascii");
  const decipher = crypto.createDecipheriv("aes-128-cbc", key, key);
  const decoded = Buffer.concat([decipher.update(framed.subarray(2)), decipher.final()]).toString("utf8");
  assert.deepEqual(JSON.parse(decoded), payload());
  assert.equal(result.parse.encoding, "experimental-wsg-13801");
  assert.equal(h.adapter.getCapabilities().submit, true);
  assert.equal(h.adapter.getCapabilities().poll, true);
  assert.equal(h.requests.length, 2);
});

test("account failures stop parse diagnostics before POST", async () => {
  for (const account of [{ status: 401, data: {} }, { status: 403, data: {} }, { status: 200, data: { status: 200, data: {} } }, { status: 200, data: { status: 401, data: { list: [] } } }]) {
    const h = harness([account]);
    const report = await h.adapter.probeParseCompatibility(magnet);
    assert.notEqual(report.account.outcome, "confirmed");
    assert.equal(report.parse, undefined);
    assert.equal(h.requests.length, 1);
    assert.equal(h.requests[0].method, "GET");
  }
});

test("invalid magnets and unsupported encodings fail locally without account access", async () => {
  const h = harness();
  await assert.rejects(h.adapter.probeParseCompatibility("https://arbitrary.invalid/file"), (error) => error.code === "INVALID_MAGNET");
  await assert.rejects(h.adapter.probeParseCompatibility(magnet, "arbitrary-encoding"), (error) => error.code === "INVALID_PROBE_ENCODING");
  assert.equal(h.requests.length, 0);
});

test("parse schemas return fixed types and counts while excluding all private values", async () => {
  const privateValue = "private-token-filename-path-cookie-fid-hash";
  const body = { status: 200, code: 0, message: privateValue, [privateValue]: privateValue, data: {
    token: privateValue, title: privateValue, finished: true, total_size: 123,
    files: [{ file_name: privateValue, path: privateValue, fid: privateValue }],
    file_list: [{ token: privateValue }], list: [{ token: privateValue }],
    file_info: { file_name: privateValue }, [privateValue]: privateValue,
  } };
  const h = harness([accountOk(), { status: 200, data: body }]);
  const report = await h.adapter.probeParseCompatibility(magnet);
  assert.deepEqual(clean(report.parse.schema.knownDataFields), [
    { name: "finished", type: "boolean" }, { name: "token", type: "string" },
    { name: "title", type: "string" }, { name: "total_size", type: "number" },
    { name: "files", type: "array" }, { name: "file_info", type: "object" },
    { name: "file_list", type: "array" }, { name: "list", type: "array" },
  ]);
  assert.equal(report.parse.schema.filesCount, 1);
  assert.equal(report.parse.schema.fileListCount, 1);
  assert.equal(report.parse.schema.listCount, 1);
  assert.equal(report.parse.schema.hasToken, true);
  for (const value of [privateValue, hash, "private-account-cookie"]) assert.equal(JSON.stringify(report).includes(value), false);
});

test("errors and rejected responses are summarized without retry or raw exception leakage", async () => {
  const error = Object.assign(new Error("secret raw body"), { code: "ECONNABORTED", config: { headers: { Cookie: "secret-cookie" } } });
  for (const [response, outcome] of [
    [error, "timeout"], [new Error("secret raw body"), "network_error"],
    [{ status: 302, data: "secret redirect" }, "rejected"], [{ status: 403, data: {} }, "forbidden"],
    [{ status: 429, data: {} }, "rate_limited"],
    [{ status: 200, data: { status: 400, code: 123, message: "secret raw body" } }, "rejected"],
    [{ status: 200, data: "secret html" }, "unexpected_response"],
  ]) {
    const h = harness([accountOk(), response]);
    const report = await h.adapter.probeParseCompatibility(magnet);
    assert.equal(report.parse.outcome, outcome);
    assert.equal(h.requests.length, 2);
    assert.equal(JSON.stringify(report).includes("secret"), false);
  }
});

test("invalid submit and poll requests cannot invoke the diagnostic transport", async () => {
  const h = harness();
  await assert.rejects(h.adapter.submit({ previewId: "x", selectedFileIds: ["x"], targetFolderId: "0" }), (error) => error.code === "INVALID_SUBMIT_REQUEST");
  await assert.rejects(h.adapter.poll("invalid task ID"), (error) => error.code === "INVALID_TASK_ID");
  assert.equal(h.requests.length, 0);
});

test("non-200 parse diagnostics preserve numeric provider codes and safe schema only", async () => {
  const h = harness([accountOk(), { status: 400, data: { status: 400, code: 5009, message: "secret provider encoding details", data: { token: "secret-token", files: [] } } }]);
  const report = await h.adapter.probeParseCompatibility(magnet);
  assert.equal(report.parse.outcome, "rejected");
  assert.equal(report.parse.httpStatus, 400);
  assert.equal(report.parse.apiStatus, 400);
  assert.equal(report.parse.apiCode, 5009);
  assert.equal(report.parse.schema.hasToken, true);
  assert.equal(report.parse.schema.filesCount, 0);
  assert.equal(JSON.stringify(report).includes("secret"), false);
});

test("read-only offline list uses the first-party task metadata path", async () => {
  const ok = { status: 200, data: { status: 200, code: 0, data: { list: [] } } };
  const h = harness([accountOk(), ok, ok, ok]);
  const result = await h.adapter.probeReadOnly();
  const request = h.requests[3];
  const url = new URL(request.url);
  assert.equal(request.method, "GET");
  assert.equal(url.pathname, "/1/clouddrive/task/current/list");
  assert.equal(url.searchParams.get("task_type"), "5,6");
  assert.equal(url.searchParams.get("status"), "0,1,3");
  assert.equal(url.searchParams.get("_size"), "1");
  assert.equal(result.offlineList.evidence, "first-party-bundle");
});

function formalBody(overrides = {}) {
  return { status: 200, data: { status: 200, code: 0, data: {
    token: "provider-secret-token", finished: true, title: "Fixture show", total_size: 300,
    files: [
      { file_no: 0, file_name: "Show/ep1.mkv", path: "/Show/ep1.mkv", size: 100 },
      { file_no: "1", file_name: "ep2.mkv", path: "Show/ep2.mkv", size: 200 },
    ], ...overrides,
  } } };
}

test("formal parse uses the verified raw WG request and validates an owned internal resource", async () => {
  const h = harness([formalBody()]);
  const resource = await h.adapter.parse(`${magnet.toLowerCase()}&tr=http%3A%2F%2Fprivate.invalid`);
  assert.equal(h.requests.length, 1);
  const request = h.requests[0];
  assert.equal(request.method, "POST");
  assert.equal(request.headers["X-U-Content-Encoding"], "wg");
  assert.equal(request.data, encodedFixture);
  assert.equal(request.transformRequest[0](request.data), encodedFixture);
  assert.equal(request.maxContentLength, 8 * 1024 * 1024);
  assert.equal(request.timeout, 30000);
  assert.equal(request.maxRedirects, 0);
  assert.equal(resource.finished, true);
  assert.equal(resource.infoHash, hash);
  assert.equal(resource.totalSize, 300);
  assert.equal(resource.providerToken, "provider-secret-token");
  assert.deepEqual(clean(resource.files), [
    { id: "0", parentId: null, name: "ep1.mkv", path: "Show/ep1.mkv", kind: "file", size: 100 },
    { id: "1", parentId: null, name: "ep2.mkv", path: "Show/ep2.mkv", kind: "file", size: 200 },
  ]);
  assert.equal(Object.isFrozen(resource), true);
  assert.equal(Object.isFrozen(resource.files), true);
  assert.equal(Object.isFrozen(resource.files[0]), true);
  assert.equal(Object.getOwnPropertyDescriptor(resource, "providerToken").enumerable, false);
  assert.equal(Object.getOwnPropertyDescriptor(resource, "providerToken").writable, false);
  assert.equal(JSON.stringify(resource).includes("provider-secret-token"), false);
});

test("formal parse omits aggregate directory IDs and handles root or directory-only paths", async () => {
  const h = harness([formalBody({ files: [
    { file_no: "0,1", file_name: "Show", path: "Show", size: 300 },
    { file_no: 0, file_name: "ep1.mkv", path: "", size: 100 },
    { file_no: 1, file_name: "ep2.mkv", path: "Show/", size: 200 },
  ] })]);
  const resource = await h.adapter.parse(magnet);
  assert.deepEqual(clean(resource.files.map((file) => file.id)), ["0", "1"]);
  assert.deepEqual(clean(resource.files.map((file) => file.path)), ["ep1.mkv", "Show/ep2.mkv"]);
});

test("unfinished parse is a fixed error without polling or returning its token", async () => {
  const h = harness([formalBody({ finished: false, token: "unfinished-secret-token", files: undefined })]);
  await assert.rejects(h.adapter.parse(magnet), (error) => {
    assert.equal(error.code, "PARSING_NOT_FINISHED");
    assert.equal(JSON.stringify(error).includes("unfinished-secret-token"), false);
    assert.equal("cause" in error, false);
    return true;
  });
  assert.equal(h.requests.length, 1);
});

test("formal parse rejects malformed tokens, sizes, flags, file counts and single-file fallbacks", async () => {
  for (const overrides of [
    { token: "" }, { token: "a".repeat(16385) }, { token: "secret\nvalue" },
    { title: "" }, { title: 123 }, { finished: 1 },
    { total_size: -1 }, { total_size: 1.5 }, { total_size: Number.MAX_SAFE_INTEGER + 1 },
    { files: [] }, { files: Array.from({ length: 10001 }, () => ({})) },
    { files: undefined, file_info: { file_no: 0, file_name: "secret.mkv", path: "", size: 100 } },
    { files: [{ file_no: "0,1", file_name: "Show", path: "Show", size: 300 }] },
  ]) {
    const h = harness([formalBody(overrides)]);
    await assert.rejects(h.adapter.parse(magnet), (error) => error.code === "INVALID_UPSTREAM_RESPONSE");
    assert.equal(h.requests.length, 1);
  }
});

test("formal parse rejects duplicate leaf IDs and unsafe relative paths", async () => {
  const leaf = { file_no: 0, file_name: "movie.mkv", path: "Show/movie.mkv", size: 100 };
  const cases = [
    [leaf, { ...leaf, file_no: "0", path: "Other/movie.mkv" }],
    [leaf, { ...leaf, file_no: 1 }],
    [{ ...leaf, file_no: -1 }], [{ ...leaf, file_no: "bad,id" }],
    [{ ...leaf, size: "100" }],
    ...["../movie.mkv", "Show/../movie.mkv", "./movie.mkv", "C:/movie.mkv", "/C:/movie.mkv", "//host/share/movie.mkv", "Show\\movie.mkv", "Show//movie.mkv", "https://private.invalid/movie.mkv", "Show/secret\u0000.mkv"].map((path) => [{ ...leaf, path }]),
    [{ ...leaf, file_name: "../movie.mkv" }],
  ];
  for (const files of cases) {
    const h = harness([formalBody({ files })]);
    await assert.rejects(h.adapter.parse(magnet), (error) => {
      assert.equal(error.code, "INVALID_UPSTREAM_RESPONSE");
      assert.equal(error.message.includes("movie.mkv"), false);
      assert.equal("cause" in error, false);
      return true;
    });
  }
});

test("formal parse replaces provider and Axios errors with fixed messages and no retries", async () => {
  const axiosError = Object.assign(new Error("Cookie secret-token filename.mkv"), { config: { headers: { Cookie: "secret-cookie" } } });
  for (const [response, code] of [
    [axiosError, "UPSTREAM_UNAVAILABLE"],
    [{ status: 401, data: { status: 401, code: 31007, message: "secret-cookie" } }, "UPSTREAM_REJECTED"],
    [{ status: 429, data: {} }, "UPSTREAM_REJECTED"],
    [{ status: 302, data: {} }, "UPSTREAM_REJECTED"],
    [{ status: 200, data: { status: 200, code: 3, message: "secret-cookie" } }, "UPSTREAM_REJECTED"],
  ]) {
    const h = harness([response]);
    await assert.rejects(h.adapter.parse(magnet), (error) => {
      assert.equal(error.code, code);
      assert.equal("cause" in error, false);
      assert.equal(JSON.stringify(error).includes("secret"), false);
      assert.equal(error.message.includes("filename"), false);
      return true;
    });
    assert.equal(h.requests.length, 1);
  }
});
