import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import vm from "node:vm";
import crypto from "node:crypto";
import { createRequire } from "node:module";

const frontendRequire = createRequire(new URL("../../frontend/package.json", import.meta.url));
const ts = frontendRequire("typescript");
function compile(path, dependencies) {
  const source = fs.readFileSync(new URL(path, import.meta.url), "utf8");
  const code = ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, esModuleInterop: true,
  } }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, { module, exports: module.exports, URL, URLSearchParams, Buffer, require: (name) => {
    if (Object.prototype.hasOwnProperty.call(dependencies, name)) return dependencies[name];
    throw new Error("Unexpected dependency: " + name);
  } });
  return module.exports;
}
const codec = compile("../src/services/quark/QuarkWgCodec.ts", { crypto });
const { QuarkOfflineAdapter, QuarkOfflineError } = compile("../src/services/quark/QuarkOfflineAdapter.ts", {
  "./QuarkWgCodec": codec, axios: { request() { throw new Error("Real network disabled"); } },
});
const clean = (value) => JSON.parse(JSON.stringify(value));
const ok = (data, metadata) => ({ status: 200, data: { status: 200, code: 0, data, ...(metadata ? { metadata } : {}) } });
const list = (items = [], metadata) => ok({ list: items }, metadata);
const input = (extra = {}) => ({ providerToken: "private-provider-token", selectedFileIds: ["0", "3"], targetFolderId: "selected-dir", ...extra });

function harness(responses = []) {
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

function decodeWg(encoded) {
  const framed = Buffer.from(encoded, "base64");
  assert.equal(framed.readUInt16BE(0), 13801);
  const key = Buffer.from("2106f55fd41e800c", "ascii");
  const decipher = crypto.createDecipheriv("aes-128-cbc", key, key);
  return JSON.parse(Buffer.concat([decipher.update(framed.subarray(2)), decipher.final()]).toString("utf8"));
}

test("submit sends a raw WG frame with exactly the chosen leaf file numbers", async () => {
  const h = harness([ok({ task_id: "task-123", finished: false })]);
  const result = await h.adapter.submit(input({ title: "资源标题", previewId: "not-a-token", url: "http://localhost/private" }));
  assert.deepEqual(clean(result), { taskId: "task-123", state: "queued" });
  assert.equal(h.requests.length, 1);
  const request = h.requests[0];
  assert.equal(request.method, "POST");
  assert.equal(request.url, "https://drive-pc.quark.cn/1/clouddrive/offline/download/submit?pr=ucpro&fr=pc&sys=win32&uc_param_str=");
  assert.deepEqual(decodeWg(request.data), {
    token: "private-provider-token", entry: "download", parse_mode: 0, pdir_fid: "selected-dir",
    auto_select: false, selected_files: ["0", "3"], title: "资源标题",
  });
  assert.equal(typeof request.data, "string");
  assert.equal(request.transformRequest.length, 1);
  assert.equal(request.transformRequest[0](request.data), request.data);
  assert.equal(request.headers.Cookie, "private-account-cookie");
  assert.equal(request.headers["X-U-Content-Encoding"], "wg");
  assert.equal(request.headers["Content-Type"], "application/json");
  assert.equal(request.maxRedirects, 0);
  assert.equal(request.timeout, 30000);
  assert.equal(request.validateStatus(302), true);
  for (const secret of ["private-provider-token", "private-account-cookie", "selected-dir", "资源标题"]) {
    assert.equal(JSON.stringify(result).includes(secret), false);
  }
});

test("submit snapshots the selection and omits an absent optional title", async () => {
  const h = harness([ok({ task_id: 123, finished: false })]);
  const selection = input();
  const pending = h.adapter.submit(selection);
  selection.selectedFileIds.push("5");
  selection.targetFolderId = "changed";
  const result = await pending;
  assert.equal(result.taskId, "123");
  const payload = decodeWg(h.requests[0].data);
  assert.deepEqual(payload.selected_files, ["0", "3"]);
  assert.equal(payload.pdir_fid, "selected-dir");
  assert.equal("title" in payload, false);
});

test("submit rejects invalid tokens, destinations, titles, and frontend preview IDs locally", async () => {
  const invalid = [null, undefined, [], {},
    { previewId: "owned-preview", selectedFileIds: ["0"], targetFolderId: "0" },
    input({ providerToken: "" }), input({ providerToken: "secret\nheader" }), input({ providerToken: "a".repeat(16385) }),
    input({ targetFolderId: "http://localhost/fid" }), input({ targetFolderId: "dir/child" }),
    input({ targetFolderId: 0 }), input({ targetFolderId: "" }), input({ targetFolderId: "a".repeat(129) }),
    input({ title: "" }), input({ title: "bad\rtitle" }), input({ title: "a".repeat(1025) }), input({ title: {} }),
  ];
  for (const value of invalid) {
    const h = harness();
    await assert.rejects(h.adapter.submit(value), (error) => error instanceof QuarkOfflineError && error.code === "INVALID_SUBMIT_REQUEST");
    assert.equal(h.requests.length, 0);
  }
});

test("submit rejects empty, duplicate, aggregate, sparse, and oversized selections locally", async () => {
  for (const selectedFileIds of [undefined, null, "0,3", [], [0], ["0", "0"], ["0,3"], ["folder/id"],
    [""], ["1\n"], ["a".repeat(129)], [{}], Array(1), Array.from({ length: 10001 }, (_, i) => String(i))]) {
    const h = harness();
    await assert.rejects(h.adapter.submit(input({ selectedFileIds })), (error) => error.code === "INVALID_SELECTION");
    assert.equal(h.requests.length, 0);
  }
});

test("immediate completion requires literal finished=true and a recognized result FID", async () => {
  for (const [fields, expectedFid] of [
    [{ fid: "saved-file", dir_fid: "container", play_info: { fid: "play" }, file_info: { fid: "file" } }, "saved-file"],
    [{ dir_fid: "saved-directory" }, "saved-directory"],
    [{ fid: "0", play_info: { fid: "play-file" } }, "play-file"],
    [{ fid: {}, dir_fid: "invalid/dir", file_info: { fid: 234 } }, "234"],
  ]) {
    const h = harness([ok({ task_id: "task-id", finished: true, ...fields })]);
    assert.deepEqual(clean(await h.adapter.submit(input())), { taskId: "task-id", state: "completed", progress: 100, savedFileIds: [expectedFid] });
  }
});

test("submit never infers completion from progress, parent FID, or unconfirmed finished values", async () => {
  for (const fields of [
    { progress: 1000 }, { status: 2, progress: 1000, fid: "saved" },
    { finished: false, fid: "saved" }, { finished: "true", fid: "saved" },
    { finished: true, pdir_fid: "parent-dir" }, { finished: true, fid: "0" },
    { finished: true, fid: "invalid/fid" },
  ]) {
    const h = harness([ok({ task_id: "task-id", ...fields })]);
    const result = await h.adapter.submit(input());
    assert.equal(result.state, "queued");
    assert.equal(result.savedFileIds, undefined);
  }
  for (const [status, state] of [[1, "downloading"], [3, "failed"], [4, "cancelled"], [99, "unknown"]]) {
    const h = harness([ok({ task_id: "task-id", status, progress: 1000, finished: status === 1 ? false : true, fid: "saved" })]);
    assert.equal((await h.adapter.submit(input())).state, state);
  }
});

test("an unfinished submit result is resolved by polling without a second submit", async () => {
  for (const submission of [
    { finished: true, pdir_fid: "parent-only" },
    { finished: false, status: 2, progress: 1000, fid: "not-confirmed-yet" },
  ]) {
    const h = harness([ok({ task_id: "stable-task", ...submission }),
      list(), list([{ task_id: "stable-task", status: 2, file_info: { fid: "confirmed-result" } }])]);
    const submitted = await h.adapter.submit(input());
    assert.equal(submitted.state, "queued");
    assert.equal(submitted.savedFileIds, undefined);
    const completed = await h.adapter.poll(submitted.taskId);
    assert.deepEqual(clean(completed), { taskId: "stable-task", state: "completed", progress: 100, savedFileIds: ["confirmed-result"] });
    assert.deepEqual(h.requests.map((request) => request.method), ["POST", "GET", "GET"]);
  }
});

test("parallel submissions and polls keep each account cookie and provider token isolated", async () => {
  const requests = [];
  const transport = { request: async (request) => {
    requests.push(request);
    await Promise.resolve();
    const account = request.headers.Cookie;
    return request.method === "POST" ? ok({ task_id: "task-" + account, finished: false })
      : list([{ task_id: "task-" + account, status: 2, fid: "result-" + account }]);
  } };
  const first = new QuarkOfflineAdapter({ cookie: "account-a", transport });
  const second = new QuarkOfflineAdapter({ cookie: "account-b", transport });
  const submitted = await Promise.all([first.submit(input({ providerToken: "token-a" })),
    second.submit(input({ providerToken: "token-b" }))]);
  const completed = await Promise.all([first.poll(submitted[0].taskId), second.poll(submitted[1].taskId)]);
  const posts = requests.filter((request) => request.method === "POST");
  assert.deepEqual(posts.map((request) => [request.headers.Cookie, decodeWg(request.data).token]),
    [["account-a", "token-a"], ["account-b", "token-b"]]);
  assert.deepEqual(completed.map((task) => [task.taskId, ...clean(task.savedFileIds)]),
    [["task-account-a", "result-account-a"], ["task-account-b", "result-account-b"]]);
  assert.doesNotMatch(JSON.stringify({ first, second, submitted, completed }), /token-a|token-b|Cookie/);
});

test("a response without a usable task ID stays uncertain even with finished=true", async () => {
  for (const task_id of [undefined, null, "", "0", {}, [], "task/id", Number.MAX_SAFE_INTEGER + 1]) {
    const h = harness([ok({ task_id, finished: true, fid: "saved-fid" })]);
    await assert.rejects(h.adapter.submit(input()), (error) => error.code === "SUBMIT_OUTCOME_UNKNOWN");
    assert.equal(h.requests.length, 1);
  }
});

test("submit never retries network errors or timeouts and redacts transport details", async () => {
  for (const code of ["ECONNABORTED", "ETIMEDOUT", "ECONNRESET", "ENOTFOUND"]) {
    const error = Object.assign(new Error("private-account-cookie private-provider-token"), { code,
      config: { headers: { Cookie: "private-account-cookie" }, data: "private-provider-token" } });
    const h = harness([error, ok({ task_id: "must-not-submit-twice" })]);
    await assert.rejects(h.adapter.submit(input()), (failure) => {
      assert.equal(failure.code, "SUBMIT_OUTCOME_UNKNOWN");
      assert.equal(failure.cause, undefined);
      assert.equal(failure.config, undefined);
      assert.equal((JSON.stringify(failure) + failure.message + failure.stack).includes("private-"), false);
      return true;
    });
    assert.equal(h.requests.length, 1);
  }
});

test("server, malformed, and redirected submit responses are uncertain without retry", async () => {
  for (const response of [
    { status: 503, data: { status: 503, code: 50000, message: "private-body" } },
    { status: 502, data: "private-html" }, { status: 302, data: "private-redirect" },
    { status: 200, data: "private-html" }, { status: 200, data: { data: {} } }, ok(null),
  ]) {
    const h = harness([response]);
    await assert.rejects(h.adapter.submit(input()), (error) => {
      assert.equal(error.code, "SUBMIT_OUTCOME_UNKNOWN");
      assert.equal((JSON.stringify(error) + error.message).includes("private-"), false);
      return true;
    });
    assert.equal(h.requests.length, 1);
  }
});

test("definite submit rejection returns a fixed message and a numeric business code only", async () => {
  for (const response of [
    { status: 200, data: { status: 400, code: 32005, message: "private-error", data: { token: "private-token" } } },
    { status: 403, data: { status: 403, code: 31001, message: "private-error" } },
    { status: 429, data: { message: "private-error" } },
  ]) {
    const h = harness([response]);
    await assert.rejects(h.adapter.submit(input()), (error) => {
      assert.equal(error.code, "UPSTREAM_REJECTED");
      assert.equal(error.providerErrorCode, response.data.code);
      assert.equal((JSON.stringify(error) + error.message).includes("private-"), false);
      return true;
    });
    assert.equal(h.requests.length, 1);
  }
});

test("poll uses exact task IDs and server statuses rather than completed progress", async () => {
  for (const [status, state] of [[0, "queued"], [1, "downloading"], [2, "completed"],
    [3, "failed"], [4, "cancelled"], [99, "unknown"], ["2", "unknown"], [undefined, "unknown"]]) {
    const h = harness([list([{ task_id: "target-other", status: 2, fid: "do-not-return" },
      { task_id: "target", status, progress: 1000, pdir_fid: "parent", error_code: status === 3 ? 32003 : 0 }])]);
    const result = await h.adapter.poll("target");
    assert.equal(result.taskId, "target");
    assert.equal(result.state, state);
    assert.equal(result.progress, 100);
    assert.equal(result.savedFileIds, undefined);
    assert.equal(result.providerErrorCode, status === 3 ? 32003 : undefined);
    assert.equal(h.requests.length, 1);
    assert.equal(JSON.stringify(result).includes("do-not-return"), false);
  }
});

test("poll normalizes provider thousandths and ignores nonnumeric progress", async () => {
  for (const [progress, normalized] of [[485, 48.5], [485.6, 48.6], [-10, 0], [1001, 100],
    ["500", undefined], [NaN, undefined], [Infinity, undefined], [undefined, undefined]]) {
    const h = harness([list([{ task_id: "task", status: 1, progress }])]);
    const result = await h.adapter.poll("task");
    assert.equal(result.state, "downloading");
    assert.equal(result.progress, normalized);
  }
});

test("poll searches the separate completed list and keeps requests on the fixed official path", async () => {
  const h = harness([list([{ task_id: "unrelated", status: 2, fid: "private-other-fid" }]),
    list([{ task_id: 123, status: 2, progress: 500, fid: "saved-fid", pdir_fid: "parent" }])]);
  assert.deepEqual(clean(await h.adapter.poll("123")), { taskId: "123", state: "completed", progress: 100, savedFileIds: ["saved-fid"] });
  assert.deepEqual(h.requests.map((request) => new URL(request.url).searchParams.get("status")), ["0,1,3", "2"]);
  for (const request of h.requests) {
    const url = new URL(request.url);
    assert.equal(request.method, "GET");
    assert.equal(url.origin + url.pathname, "https://drive-pc.quark.cn/1/clouddrive/task/current/list");
    assert.equal(url.searchParams.get("task_type"), "5,6");
    assert.equal(request.headers.Cookie, "private-account-cookie");
    assert.equal(request.maxRedirects, 0);
    assert.equal(request.timeout, 15000);
    assert.equal("data" in request, false);
  }
});

test("poll uses result FID precedence and never substitutes pdir_fid", async () => {
  for (const [fields, expected] of [
    [{ fid: "file", dir_fid: "directory" }, ["file"]],
    [{ dir_fid: "directory" }, ["directory"]],
    [{ play_info: { fid: "play" } }, ["play"]],
    [{ file_info: { fid: "nested" } }, ["nested"]],
    [{ pdir_fid: "parent-only" }, undefined],
    [{ fid: "0", dir_fid: "invalid/fid", play_info: { fid: {} } }, undefined],
  ]) {
    const h = harness([list([{ task_id: "task", status: 2, ...fields }])]);
    const result = await h.adapter.poll("task");
    assert.equal(result.state, "completed");
    assert.deepEqual(result.savedFileIds ? clean(result.savedFileIds) : undefined, expected);
  }
});

test("poll follows validated pagination cursors and does not forward provider URLs", async () => {
  const h = harness([
    list([{ task_id: "other-1" }], { filter_end_task_id: "cursor-1", filter_end_time: 1712340000, next_url: "http://localhost/private" }),
    list([{ task_id: "other-2" }], { filter_end_task_id: "cursor-2", filter_end_time: "1712339999" }),
    list([{ task_id: "target", status: 1, progress: 231 }]),
  ]);
  assert.deepEqual(clean(await h.adapter.poll("target")), { taskId: "target", state: "downloading", progress: 23.1 });
  assert.equal(h.requests.length, 3);
  assert.equal(new URL(h.requests[1].url).searchParams.get("filter_end_task_id"), "cursor-1");
  assert.equal(new URL(h.requests[1].url).searchParams.get("filter_end_time"), "1712340000");
  assert.equal(new URL(h.requests[2].url).searchParams.get("filter_end_task_id"), "cursor-2");
  for (const request of h.requests) assert.equal(new URL(request.url).hostname, "drive-pc.quark.cn");
});

test("poll mirrors incremental official list sizes when no valid cursor is available", async () => {
  const first = Array.from({ length: 100 }, (_, i) => ({ task_id: "other-" + i, status: 1 }));
  const h = harness([list(first, { filter_end_task_id: "http://localhost", filter_end_time: "invalid" }),
    list([...first, { task_id: "target", status: 2, fid: "saved" }])]);
  assert.equal((await h.adapter.poll("target")).state, "completed");
  assert.deepEqual(h.requests.map((request) => new URL(request.url).searchParams.get("_size")), ["100", "200"]);
  for (const request of h.requests) assert.equal(new URL(request.url).searchParams.has("filter_end_task_id"), false);
});

test("poll bounds both list scans and leaves an unfound or disappeared task unknown", async () => {
  const responses = [];
  for (let group = 0; group < 2; group++) {
    for (let page = 1; page <= 5; page++) responses.push(list(Array.from({ length: page * 100 }, (_, i) => ({ task_id: "other-" + i, status: 2 }))));
  }
  const h = harness(responses);
  assert.deepEqual(clean(await h.adapter.poll("missing")), { taskId: "missing", state: "unknown" });
  assert.equal(h.requests.length, 10);
  assert.deepEqual(h.requests.map((request) => new URL(request.url).searchParams.get("_size")),
    ["100", "200", "300", "400", "500", "100", "200", "300", "400", "500"]);
  const empty = harness([list(), list()]);
  assert.deepEqual(clean(await empty.adapter.poll("deleted")), { taskId: "deleted", state: "unknown" });
  assert.equal(empty.requests.length, 2);
});

test("repeated provider cursors cannot create an unbounded polling loop", async () => {
  const page = () => list([{ task_id: "other", status: 1 }], { filter_end_task_id: "same-cursor", filter_end_time: 123 });
  const h = harness([page(), page(), list()]);
  assert.equal((await h.adapter.poll("missing")).state, "unknown");
  assert.equal(h.requests.length, 3);
});

test("poll rejects malformed IDs without any account/network access", async () => {
  for (const taskId of [undefined, null, 123, {}, [], "", "0", "bad id", "http://localhost/private", "a".repeat(129), "id\n"]) {
    const h = harness();
    await assert.rejects(h.adapter.poll(taskId), (error) => error.code === "INVALID_TASK_ID");
    assert.equal(h.requests.length, 0);
  }
});

test("poll errors are sanitized, not retried, and never reported as successful completion", async () => {
  const privateValue = "private-cookie-token-filename-message";
  for (const [response, code] of [
    [Object.assign(new Error(privateValue), { config: { headers: { Cookie: privateValue } } }), "UPSTREAM_UNAVAILABLE"],
    [{ status: 401, data: { code: 31001, message: privateValue } }, "UPSTREAM_REJECTED"],
    [{ status: 200, data: { status: 200, code: 32003, message: privateValue } }, "UPSTREAM_REJECTED"],
    [ok({ task_list: [{ task_id: "task", status: 2 }] }), "INVALID_UPSTREAM_RESPONSE"],
    [ok({ list: {} }), "INVALID_UPSTREAM_RESPONSE"],
  ]) {
    const h = harness([response]);
    await assert.rejects(h.adapter.poll("task"), (error) => {
      assert.equal(error.code, code);
      assert.equal((JSON.stringify(error) + error.message + error.stack).includes(privateValue), false);
      assert.equal(error.config, undefined);
      assert.equal(error.cause, undefined);
      return true;
    });
    assert.equal(h.requests.length, 1);
  }
});
