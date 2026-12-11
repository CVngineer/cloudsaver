import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import vm from "node:vm";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const frontendRequire = createRequire(new URL("../../frontend/package.json", import.meta.url));
const ts = frontendRequire("typescript");
const source = fs.readFileSync(new URL("../src/services/ActionService.ts", import.meta.url), "utf8");
const code = ts.transpileModule(source, { compilerOptions: {
  target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS,
  experimentalDecorators: true, esModuleInterop: true,
} }).outputText;

function harness(configuredTrigger = "subscription_new", enabled = true, owner = "user-1", options = {}) {
  const requests = [], logs = [], logAttempts = [], waits = [];
  const responses = [...(options.responses ?? [{ status: 204, data: null }])];
  const action = {
    id: 7, userId: owner, enabled, trigger: configuredTrigger, delaySeconds: 0,
    headers: {}, queryParams: {}, contentType: "json", body: "{\"title\":\"{{title}}\"}",
    url: "https://example.test/hook", method: "POST", retryCount: 0, retryDelaySeconds: 0,
  };
  const module = { exports: {} };
  const dependencies = {
    axios: { request: async (request) => {
      requests.push(request);
      const response = responses.shift();
      if (response instanceof Error) throw response;
      if (!response) throw new Error("Unexpected additional request");
      return response;
    } },
    inversify: { injectable: () => () => {} },
    "../models/AutomationAction": { __esModule: true, default: { findOne: async ({ where }) => where.userId === owner && action.enabled && where.enabled ? action : null } },
    "../models/ActionLog": { __esModule: true, default: { create: async (entry) => {
      logAttempts.push(entry);
      if (options.logError) throw options.logError;
      logs.push(entry);
    } } },
    "../models/QuarkSubscription": { __esModule: true, default: {} },
    "../config/database": { __esModule: true, default: { transaction: async (fn) => fn({}) } },
    "../utils/keyValueRecord": { normalizeKeyValueRecord: (value) => value || {} },
  };
  vm.runInNewContext(code, {
    module, exports: module.exports, URL, URLSearchParams,
    setTimeout: (callback, milliseconds) => { waits.push(milliseconds); callback(); return 0; },
    require: (name) => dependencies[name] || (name.startsWith("node:") ? require(name) : (() => { throw new Error("Unexpected dependency: " + name); })()),
  }, { filename: "ActionService.js" });
  return { service: new module.exports.ActionService(), requests, logs, logAttempts, waits, action };
}

test("manual execution can run a subscription-triggered action with an empty context", async () => {
  const h = harness("subscription_new");
  await h.service.execute(7, "user-1", "manual", {});
  assert.equal(h.requests.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(h.requests[0].data)), { title: "" });
  assert.equal(h.logs[0].trigger, "manual");
});

test("manual execution can run a save-triggered action and interpolates supplied context", async () => {
  const h = harness("save_success");
  await h.service.execute(7, "user-1", "manual", { title: "Fixture title" });
  assert.equal(JSON.parse(JSON.stringify(h.requests[0].data)).title, "Fixture title");
  assert.equal(h.logs[0].trigger, "manual");
});

test("automatic execution still requires the configured trigger to match", async () => {
  const h = harness("subscription_new");
  await assert.rejects(h.service.execute(7, "user-1", "save_success", {}), /触发条件与当前操作不匹配/);
  assert.equal(h.requests.length, 0);
  assert.equal(h.logs.length, 0);
});

test("manual override retains owner and enabled checks", async () => {
  const wrongOwner = harness("save_success", true, "other-user");
  await assert.rejects(wrongOwner.service.execute(7, "user-1", "manual", {}), /不存在或已停用/);
  assert.equal(wrongOwner.requests.length, 0);
  const disabled = harness("save_success", false);
  await assert.rejects(disabled.service.execute(7, "user-1", "manual", {}), /不存在或已停用/);
  assert.equal(disabled.requests.length, 0);
});

test("successful webhook is never resent when its success log cannot be written", async () => {
  const h = harness("save_success", true, "user-1", { logError: new Error("private-database-cookie-token") });
  h.action.retryCount = 3; h.action.retryDelaySeconds = 2;
  const result = await h.service.execute(7, "user-1", "save_success", { offlineJobId: "job-1" });
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { status: 204, data: null, logRecorded: false });
  assert.equal(h.requests.length, 1);
  assert.equal(h.logs.length, 0);
  assert.equal(h.logAttempts.length, 1);
  assert.equal(h.logAttempts[0].status, "success");
  assert.equal(h.waits.length, 0);
  assert.doesNotMatch(JSON.stringify(result), /private-database|cookie|token/i);
});

test("configured HTTP retries still recover from a failed request and log success once", async () => {
  const failure = Object.assign(new Error("private-axios-error"), { response: { status: 503 } });
  const h = harness("save_success", true, "user-1", { responses: [failure, { status: 201, data: { accepted: true } }] });
  h.action.retryCount = 2; h.action.retryDelaySeconds = 3;
  const result = await h.service.execute(7, "user-1", "save_success", {});
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { status: 201, data: { accepted: true } });
  assert.equal(h.requests.length, 2);
  assert.deepEqual(h.waits, [3000]);
  assert.equal(h.logs.length, 1);
  assert.equal(h.logs[0].status, "success");
  assert.doesNotMatch(JSON.stringify(h.logs), /private-axios-error/);
});

test("configured HTTP retry exhaustion produces one safe failure log and fixed error", async () => {
  const secret = "private-axios-cookie-token-url";
  const failure = Object.assign(new Error(secret), { response: { status: 503 }, config: { headers: { Cookie: secret } } });
  const h = harness("save_success", true, "user-1", { responses: [failure, failure, failure] });
  h.action.retryCount = 2; h.action.retryDelaySeconds = 1;
  await assert.rejects(h.service.execute(7, "user-1", "save_success", {}), (error) => {
    assert.equal(error.message, "动作请求失败（HTTP 503）");
    assert.equal(error.config, undefined);
    assert.equal(error.cause, undefined);
    assert.doesNotMatch(error.message + error.stack + JSON.stringify(error), /private-axios/);
    return true;
  });
  assert.equal(h.requests.length, 3);
  assert.deepEqual(h.waits, [1000, 1000]);
  assert.equal(h.logs.length, 1);
  assert.equal(h.logs[0].status, "failed");
  assert.equal(h.logs[0].error, "动作请求失败（HTTP 503）");
  assert.doesNotMatch(JSON.stringify(h.logs), /private-axios/);
});

test("a failure-log error cannot mask the sanitized request error or add HTTP attempts", async () => {
  const failure = Object.assign(new Error("private-network-details"), { code: "ECONNABORTED" });
  const h = harness("save_success", true, "user-1", { responses: [failure, failure], logError: new Error("private-db-details") });
  h.action.retryCount = 1;
  await assert.rejects(h.service.execute(7, "user-1", "save_success", {}), (error) => {
    assert.equal(error.message, "动作请求超时，请检查目标服务状态");
    assert.doesNotMatch(error.message + error.stack + JSON.stringify(error), /private-/);
    return true;
  });
  assert.equal(h.requests.length, 2);
  assert.equal(h.logAttempts.length, 1);
  assert.equal(h.logAttempts[0].status, "failed");
});

test("a successful HTTP retry is not repeated when subsequent log persistence fails", async () => {
  const failure = Object.assign(new Error("private-failed-call"), { code: "ECONNRESET" });
  const h = harness("save_success", true, "user-1", {
    responses: [failure, { status: 200, data: { ok: true } }], logError: new Error("private-log-failure"),
  });
  h.action.retryCount = 3;
  const result = await h.service.execute(7, "user-1", "save_success", {});
  assert.equal(result.status, 200);
  assert.equal(result.logRecorded, false);
  assert.equal(h.requests.length, 2);
  assert.equal(h.logAttempts.length, 1);
});
