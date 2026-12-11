import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import vm from "node:vm";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { selectSubscriptionFiles } from "../src/utils/subscriptionPolicy.ts";
import * as sources from "../src/utils/subscriptionSources.ts";

const ts = createRequire(new URL("../../frontend/package.json", import.meta.url))("typescript");
function load(relative, dependencies) {
  const module = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(new URL(relative, import.meta.url), "utf8"), { compilerOptions: { target: 7, module: 1, esModuleInterop: true, experimentalDecorators: true } }).outputText;
  vm.runInNewContext(code, { module, exports: module.exports, URL, Date, Error, setInterval: () => 0, setTimeout: (fn) => { fn(); return 0; }, require(name) { if (!(name in dependencies)) throw new Error("Unexpected dependency " + name); return dependencies[name]; } });
  return module.exports;
}
const { normalizeManualSourceSearchRequest } = load("../src/services/SubscriptionSourceSearchService.ts", { "node:crypto": crypto, "./PansouService": { PansouService: class {} } });
const video = (fileId, episode) => ({ fileId, fileName: `Show.S01E${episode}.mkv`, fileType: 1, fileIdToken: `token-${fileId}` });
const backup = (id = "backup-1", share = "backup", folder = "0") => ({ id, shareUrl: `https://pan.quark.cn/s/${share}`, receiveCode: "code", sourceFolderId: folder, sourceFolderName: "剧集目录" });
function harness(overrides = {}, options = {}) {
  const updates = [], reads = [], saves = [], logs = [], actions = [], hooks = [], searches = [];
  const row = { id: 1, userId: "alice", name: "Show", shareUrl: "https://pan.quark.cn/s/main", receiveCode: "", sourceFolderId: "0", sourceFolderName: "根目录", savePathId: "destination", savePathName: "目标", enabled: true, intervalMinutes: 60, runAt: "", runWeek: "*", endDate: "", nameRegex: "", policy: "all_new", knownFileIds: [], knownFileVersions: {}, episodeCursor: 0, startEpisode: 0, status: "idle", sourceProtection: sources.defaultSourceProtection(), sourceHealth: { sources: [] }, ...overrides,
    toJSON() { return Object.fromEntries(Object.entries(this).filter(([, value]) => typeof value !== "function")); },
    get(key) { return this[key]; },
    async update(patch) { updates.push(patch); if (options.update) await options.update(patch, row); Object.assign(this, patch); return this; },
    async destroy() { this.destroyed = true; },
  };
  const data = options.data || { main: [video("main-1", 1)], backup: [video("backup-1", 1)] };
  async function response(pwd, folder, light) {
    reads.push({ pwd, folder, light });
    if (options.onRead) await options.onRead(pwd, folder, light);
    const value = data[folder && folder !== "0" ? `${pwd}:${folder}` : pwd] ?? data[pwd];
    if (value instanceof Error) throw value;
    return { data: { list: value || [], pwdId: pwd, stoken: `stoken-${pwd}` } };
  }
  class Quark {
    async setCookieValue() {}
    async getShareInfo(pwd, code, config = {}) { return response(pwd, config.parentFid || "0", config.firstPageOnly === true); }
    async getShareChildren(pwd, _token, folder) { return response(pwd, folder, false); }
    async saveSharedFile(params) { saves.push(params); if (options.saveError) throw options.saveError; return { data: { completed: true }, message: "ok" }; }
  }
  class Search { async search(input) { searches.push(input); if (options.onSearch) await options.onSearch(input); if (options.searchError) throw options.searchError; return options.candidates || [{ id: "candidate", shareUrl: "https://pan.quark.cn/s/new", confidence: "candidate" }]; } }
  const { SubscriptionService } = load("../src/services/SubscriptionService.ts", {
    inversify: { injectable: () => () => {}, inject: () => () => {} },
    axios: { post: async (...args) => { hooks.push(args); if (options.hookError) throw options.hookError; return { status: 204 }; } },
    "../core/types": { TYPES: {} },
    "../models/QuarkSubscription": { __esModule: true, default: { findOne: async ({ where }) => where.id === row.id && where.userId === row.userId ? row : null, findAll: async () => { const result = row.enabled ? [{ ...row }] : []; if (options.afterFindAll) await options.afterFindAll(row); return result; }, create: async (entry) => entry } },
    "../models/QuarkSubscriptionLog": { __esModule: true, default: { create: async (entry) => logs.push(entry), destroy: async () => {} } },
    "../models/AutomationAction": { __esModule: true, default: { findOne: async () => ({ name: "fixture action", id: 7 }) } },
    "../models/UserSetting": { __esModule: true, default: { findOne: async () => options.noCookie ? null : { quarkCookie: "inert-fixture", dataValues: { taosyncUrl: "https://hook.invalid", taosyncToken: "inert-fixture" } } } },
    "./QuarkService": { QuarkService: Quark }, "./ActionService": { ActionService: class {} },
    "./SubscriptionSourceSearchService": { SubscriptionSourceSearchService: Search, normalizeManualSourceSearchRequest },
    "../utils/secret": { decryptSecret: (value) => value },
    "../models/GlobalSetting": { __esModule: true, default: { findOne: async () => null } },
    "../utils/subscriptionPolicy": { selectSubscriptionFiles }, "../utils/subscriptionSources": sources,
    "../utils/logger": { logger: { error() {} } },
    "../config/database": { __esModule: true, default: { transaction: async (fn) => fn({}) } },
  });
  const service = new SubscriptionService(new Quark(), { execute: async (...args) => { actions.push(args); if (options.actionError) throw options.actionError; } });
  return { service, row, updates, reads, saves, logs, actions, hooks, searches, data };
}

test("existing subscriptions default to protection off and backup validation is bounded and canonical", () => {
  assert.equal(sources.normalizeSourceProtection(undefined).mode, "off");
  assert.deepEqual(sources.defaultSourceProtection().backupSources, []);
  const normalized = sources.normalizeSourceProtection({ backupSources: [{ ...backup(), shareUrl: "https://pan.quark.cn/s/backup?pwd=code" }] });
  assert.equal(normalized.backupSources[0].shareUrl, "https://pan.quark.cn/s/backup");
  for (const value of [{ backupSources: Array.from({ length: 6 }, (_, i) => backup(`b${i}`, `s${i}`)) }, { backupSources: [backup("primary")] }, { backupSources: [backup(), backup()] }, { backupSources: [backup("a", "same"), { ...backup("b", "same"), shareUrl: "https://pan.quark.cn/s/same?pwd=other" }] }, { backupSources: [{ ...backup(), shareUrl: "https://pan.quark.cn.evil/s/x" }] }, { intervalMinutes: 4 }, { beforeRunMinutes: 0 }, { search: { enabled: "true" } }]) assert.throws(() => sources.normalizeSourceProtection(value));
});

test("source search and passcode boundaries match the candidate service and require an expected automatic title", () => {
  assert.throws(() => sources.normalizeSourceProtection({ mode: ["both"] }), /模式无效/);
  assert.throws(() => sources.normalizeSourceProtection({ search: { enabled: true, expectedTitle: "  " } }), /预期作品名称/);
  const config = sources.normalizeSourceProtection({ search: { enabled: true, expectedTitle: "Show", keyword: "" }, backupSources: [{ ...backup(), receiveCode: "a".repeat(32) }] });
  assert.equal(config.search.keyword, ""); assert.equal(config.backupSources[0].receiveCode.length, 32);
  for (const input of [{ search: { keyword: "a".repeat(161) } }, { search: { expectedTitle: "a".repeat(161) } }, { backupSources: [{ ...backup(), receiveCode: "a".repeat(33) }] }]) assert.throws(() => sources.normalizeSourceProtection(input));
});

test("only explicit provider invalidity is invalid; network, extraction codes and forbidden access are not", () => {
  assert.equal(sources.providerShareFailure({ message: "分享已取消" }).sourceStatus, "invalid");
  for (const body of [{ message: "获取分享失败，可能失效" }, { message: "提取码错误" }, { code: 41013 }, {}]) assert.equal(sources.providerShareFailure(body).sourceStatus, "unknown");
  assert.equal(sources.providerShareFailure({ message: "请先登录" }).sourceStatus, "auth_required");
  for (const error of [Object.assign(new Error("secret"), { code: "ETIMEDOUT" }), { response: { status: 403 } }]) assert.equal(sources.classifySourceFailure(error).status, "unknown");
  assert.equal(sources.classifySourceFailure(new Error("请先设置夸克网盘 Cookie")).status, "auth_required");
  assert.doesNotMatch(JSON.stringify(sources.classifySourceFailure(new Error("Cookie=private"))), /private/);
});

test("before-run checks occur at the advance time once, while both chooses the earlier periodic check", () => {
  const now = new Date("2026-11-14T10:00:00Z"), run = new Date("2026-11-14T12:00:00Z");
  const p = { ...sources.defaultSourceProtection(), mode: "before_run" };
  assert.equal(sources.nextSourceCheck(p, run, undefined, now), "2026-11-14T11:30:00.000Z");
  assert.equal(sources.nextSourceCheck(p, run, "2026-11-14T11:31:00Z", now), undefined);
  assert.equal(sources.nextSourceCheck({ ...p, mode: "both", intervalMinutes: 60 }, run, "2026-11-14T10:00:00Z", now), "2026-11-14T11:00:00.000Z");
});

test("manual health checks read only the selected directory first page and never advance subscription progress", async () => {
  const h = harness({ knownFileIds: ["saved"], episodeCursor: 12, lastSuccessfulScanAt: new Date(0), nextRunAt: new Date(Date.now() + 3600000), sourceProtection: { ...sources.defaultSourceProtection(), backupSources: [backup("b", "backup", "child")] } });
  const before = { ids: h.row.knownFileIds, cursor: h.row.episodeCursor, scan: h.row.lastSuccessfulScanAt, run: h.row.nextRunAt };
  const result = await h.service.checkSources("alice", 1);
  assert.equal(result.activeSourceId, "primary"); assert.equal(result.sources.length, 2);
  assert.deepEqual(h.reads, [{ pwd: "main", folder: "0", light: true }, { pwd: "backup", folder: "child", light: true }]);
  assert.deepEqual({ ids: h.row.knownFileIds, cursor: h.row.episodeCursor, scan: h.row.lastSuccessfulScanAt, run: h.row.nextRunAt }, before);
  assert.ok(h.updates.every((patch) => Object.keys(patch).every((key) => key === "sourceHealth")));
  assert.equal(h.saves.length + h.actions.length + h.hooks.length, 0);
});

test("missing Cookie reports auth required without reading any source or marking it invalid", async () => {
  const h = harness({ sourceProtection: { ...sources.defaultSourceProtection(), backupSources: [backup()] } }, { noCookie: true });
  const result = await h.service.checkSources("alice", 1);
  assert.ok(result.sources.every((source) => source.status === "auth_required"));
  assert.equal(h.reads.length + h.saves.length, 0);
});

test("source operations enforce owner scope and cannot be used with another account subscription", async () => {
  const h = harness();
  for (const method of ["checkSources", "searchSources", "runNow"]) await assert.rejects(h.service[method]("bob", 1), /不存在/);
  assert.equal(h.reads.length + h.saves.length + h.searches.length, 0);
});

test("primary failure uses the backup own folder and preserves episode cursor without retrying save or action", async () => {
  const h = harness({ policy: "after_episode", episodeCursor: 12, actionId: 7, lastSuccessfulScanAt: new Date(0), sourceProtection: { ...sources.defaultSourceProtection(), backupSources: [backup("b", "backup", "episodes")] } }, { data: { main: new sources.QuarkShareReadError("invalid", "invalid"), backup: [], "backup:episodes": [video("new-11", 11), video("new-13", 13)] } });
  const result = await h.service.runNow("alice", 1);
  assert.equal(result.added, 1); assert.equal(h.row.episodeCursor, 13);
  assert.deepEqual(Array.from(h.saves[0].fids), ["new-13"]);
  assert.equal(h.saves[0].shareCode, "backup"); assert.equal(h.actions.length, 1);
  assert.equal(h.actions[0][3].sourceFolderId, "episodes");
});

for (const policy of ["all_new", "since_scan"]) test(`${policy} switches shares by establishing a baseline before saving later additions`, async () => {
  const h = harness({ policy, knownFileIds: ["old-id"], episodeCursor: 12, lastSuccessfulScanAt: new Date(0), sourceProtection: { ...sources.defaultSourceProtection(), backupSources: [backup()] } }, { data: { main: new sources.QuarkShareReadError("invalid", "invalid"), backup: [video("backup-11", 11), video("backup-12", 12)] } });
  const first = await h.service.runNow("alice", 1);
  assert.equal(first.added, 0); assert.match(first.explanation, /基线/); assert.equal(h.row.episodeCursor, 12); assert.equal(h.saves.length, 0);
  h.data.backup.push(video("backup-13", 13));
  const second = await h.service.runNow("alice", 1);
  assert.equal(second.added, 1); assert.deepEqual(Array.from(h.saves[0].fids), ["backup-13"]);
});

test("editing backup IDs cannot alter actual source identity or bypass baseline and deduplication", async () => {
  const h = harness({ knownFileIds: ["saved"], lastSuccessfulScanAt: new Date(0), sourceHealth: { sources: [], lastScannedSourceKey: "backup:0" }, sourceProtection: { ...sources.defaultSourceProtection(), backupSources: [backup("changed-id")] } }, { data: { main: new Error("network"), backup: [video("saved", 1), video("new", 2)] } });
  assert.equal((await h.service.runNow("alice", 1)).added, 1);
  assert.deepEqual(Array.from(h.saves[0].fids), ["new"]);
});

test("network primary failures remain unknown even when a backup succeeds", async () => {
  const h = harness({ sourceProtection: { ...sources.defaultSourceProtection(), backupSources: [backup()] } }, { data: { main: Object.assign(new Error("private"), { code: "ETIMEDOUT" }), backup: [] } });
  await h.service.runNow("alice", 1);
  assert.equal(h.row.sourceHealth.sources[0].status, "unknown"); assert.equal(h.row.sourceHealth.activeSourceId, "backup-1");
  assert.equal(h.saves.length, 0);
});

test("uncertain save results pause before retries; checking health does not clear the safety stop", async () => {
  const h = harness({ actionId: 7 }, { saveError: new Error("network timeout") });
  await assert.rejects(h.service.runNow("alice", 1), /未能完整确认/);
  assert.equal(h.row.enabled, false); assert.equal(h.row.status, "submission_unknown");
  await h.service.checkSources("alice", 1);
  await assert.rejects(h.service.runNow("alice", 1), /人工核对/);
  await h.service.runDue();
  assert.equal(h.saves.length, 1); assert.equal(h.actions.length, 0);
});

test("confirmed provider rejection is distinct from an uncertain save and remains paused", async () => {
  const h = harness({}, { saveError: new sources.QuarkSaveRejectedError() });
  await assert.rejects(h.service.runNow("alice", 1), /明确返回转存失败/);
  assert.equal(h.row.status, "failed"); assert.equal(h.row.enabled, false); assert.equal(h.logs[0].addedCount, 0);
});

test("a progress database failure after confirmed save cannot cause another save or action", async () => {
  let failed = false;
  const h = harness({ actionId: 7 }, { update(patch) { if (patch.status === "success" && !failed) { failed = true; throw new Error("db"); } } });
  await assert.rejects(h.service.runNow("alice", 1), /转存已确认/);
  assert.equal(h.row.enabled, false); await h.service.runDue();
  assert.equal(h.saves.length, 1); assert.equal(h.actions.length, 0);
});

test("action failures do not switch source or replay a completed transfer", async () => {
  const h = harness({ actionId: 7, sourceProtection: { ...sources.defaultSourceProtection(), backupSources: [backup()] } }, { actionError: new Error("fixture failure") });
  assert.match((await h.service.runNow("alice", 1)).warning, /后续联动失败/);
  assert.equal((await h.service.runNow("alice", 1)).added, 0);
  assert.equal(h.saves.length, 1); assert.equal(h.actions.length, 1); assert.ok(h.reads.every((read) => read.pwd === "main"));
});

test("TaoSync timeout is not automatically retried and cannot replay on the next scan", async () => {
  const h = harness({ taosyncJobId: 3 }, { hookError: new Error("timeout") });
  assert.match((await h.service.runNow("alice", 1)).warning, /未自动重试/);
  await h.service.runNow("alice", 1);
  assert.equal(h.hooks.length, 1); assert.equal(h.saves.length, 1);
});

test("checks share the mutation lock with saves, runs, deletes and candidate searches", async () => {
  let release, entered; const started = new Promise((resolve) => { entered = resolve; });
  const h = harness({}, { onRead: async () => { entered(); await new Promise((resolve) => { release = resolve; }); } });
  const checking = h.service.checkSources("alice", 1); await started;
  for (const method of ["runNow", "remove", "searchSources"]) await assert.rejects(h.service[method]("alice", 1), /正在执行或检查/);
  await assert.rejects(h.service.save("alice", { id: 1, name: "changed" }), /正在执行或检查/);
  release(); await checking;
});

test("scheduler performs the advance check once without running a future subscription or advancing it", async () => {
  const nextRunAt = new Date(Date.now() + 60000);
  const h = harness({ nextRunAt, sourceProtection: { ...sources.defaultSourceProtection(), mode: "before_run", beforeRunMinutes: 5 } });
  await h.service.runDue(); await h.service.runDue();
  assert.equal(h.reads.length, 1); assert.equal(h.reads[0].light, true); assert.equal(h.row.nextRunAt, nextRunAt); assert.equal(h.saves.length, 0);
});

test("off mode does not add scheduled checks to existing tasks", async () => {
  const h = harness({ nextRunAt: new Date(Date.now() + 60000) });
  await h.service.runDue(); assert.equal(h.reads.length, 0);
});

test("scheduler revalidates a stale list snapshot after pause, reschedule, expiry or weekday edits", async () => {
  for (const change of [{ enabled: false }, { nextRunAt: new Date(Date.now() + 3600000) }, { endDate: "2000-01-01" }, { runWeek: String((new Date().getDay() + 1) % 7) }]) {
    const h = harness({}, { afterFindAll(row) { Object.assign(row, change); } });
    await h.service.runDue();
    assert.equal(h.reads.length + h.saves.length + h.actions.length, 0);
    if (change.endDate) assert.equal(h.row.status, "expired");
  }
});

test("scheduled execution holds the same lock throughout its cloud read", async () => {
  let release, entered; const started = new Promise((resolve) => { entered = resolve; });
  const h = harness({}, { onRead: async () => { entered(); await new Promise((resolve) => { release = resolve; }); } });
  const running = h.service.runDue(); await started;
  await assert.rejects(h.service.save("alice", { id: 1, enabled: false }), /正在执行或检查/);
  release(); await running; assert.equal(h.saves.length, 1);
});

test("manual search works with automatic search disabled and never mutates configured sources or transfers", async () => {
  const h = harness();
  const before = JSON.stringify(h.row.toJSON());
  const result = await h.service.searchSources("alice", 1);
  assert.equal(result.candidates.length, 1); assert.equal(h.row.sourceProtection.search.enabled, false); assert.equal(h.row.sourceProtection.backupSources.length, 0);
  assert.equal(h.searches[0].preserveSearchHits, true);
  assert.equal(h.saves.length + h.reads.length + h.actions.length, 0);
  assert.equal(h.updates.length, 0); assert.equal(JSON.stringify(h.row.toJSON()), before);
});

test("empty search keywords fall back to the expected title even with automatic search disabled", async () => {
  const h = harness({ sourceProtection: { ...sources.defaultSourceProtection(), search: { enabled: false, keyword: "", expectedTitle: "Expected Work" } } });
  await h.service.searchSources("alice", 1); assert.equal(h.searches[0].search.keyword, "Expected Work");
});

test("manual query overrides never merge with or persist automatic search, schedules, backups or health baselines", async () => {
  const h = harness({ enabled: false, name: "【动漫】斗破苍穹年番.更218", nextRunAt: new Date(Date.now() + 60000), knownFileIds: ["saved"], episodeCursor: 218, sourceHealth: { sources: [{ id: "primary", status: "invalid" }], candidates: [{ id: "old-candidate" }], message: "old message", checkedAt: "2026-11-14T00:00:00Z", nextCheckAt: "2026-11-14T01:00:00Z", lastScannedSourceKey: "main:0" }, sourceProtection: { ...sources.defaultSourceProtection(), mode: "both", backupSources: [backup()], search: { enabled: true, keyword: "old query", expectedTitle: "Old Work", year: 2001, season: 6 } } });
  const before = JSON.stringify(h.row.toJSON());
  const request = { search: { keyword: " ", expectedTitle: "斗破苍穹" } }, requestBefore = JSON.stringify(request);
  const result = await h.service.searchSources("alice", 1, request);
  assert.equal(result.candidates.length, 1);
  assert.equal(h.searches[0].preserveSearchHits, true);
  assert.deepEqual(JSON.parse(JSON.stringify(h.searches[0].search)), { enabled: false, keyword: "斗破苍穹", expectedTitle: "斗破苍穹" });
  assert.deepEqual(Array.from(h.searches[0].existingShareUrls), ["https://pan.quark.cn/s/main", "https://pan.quark.cn/s/backup"]);
  assert.equal(JSON.stringify(h.row.toJSON()), before); assert.equal(JSON.stringify(request), requestBefore);
  assert.equal(h.updates.length + h.reads.length + h.saves.length + h.actions.length + h.hooks.length, 0);
  await h.service.searchSources("alice", 1, {});
  assert.equal(h.searches[1].preserveSearchHits, true);
  assert.equal(h.searches[1].search.keyword, "old query"); assert.equal(h.searches[1].search.expectedTitle, "Old Work");
  assert.equal(h.searches[1].search.year, 2001); assert.equal(h.searches[1].search.season, 6);
  assert.equal(JSON.stringify(h.row.toJSON()), before);
});

test("invalid manual request conditions and foreign ownership never reach search and release the shared lock", async () => {
  const h = harness({ enabled: false });
  const before = JSON.stringify(h.row.toJSON());
  for (const input of [null, [], { enabled: true }, { search: null }, { search: { expectedTitle: "" } }, { search: { expectedTitle: "Show", keyword: "bad\nquery" } }, { search: { expectedTitle: "Show", year: "2021" } }, { search: { expectedTitle: "Show", season: 100 } }, { search: { expectedTitle: "Show", enabled: true } }]) await assert.rejects(h.service.searchSources("alice", 1, input), /请填写有效/);
  await assert.rejects(h.service.searchSources("bob", 1, { search: { expectedTitle: "Show" } }), /不存在/);
  assert.equal(h.searches.length + h.updates.length, 0);
  await h.service.searchSources("alice", 1, { search: { expectedTitle: "Show" } });
  assert.equal(h.searches.length, 1); assert.equal(JSON.stringify(h.row.toJSON()), before);
});

test("manual search holds the shared lock through completion and failures leave no writes or stale lock", async () => {
  let release, entered; const started = new Promise(resolve => { entered = resolve; });
  const options = { onSearch: async () => { entered(); await new Promise(resolve => { release = resolve; }); }, searchError: new Error("search failed") };
  const h = harness({ enabled: false }, options);
  const before = JSON.stringify(h.row.toJSON());
  const search = h.service.searchSources("alice", 1, { search: { expectedTitle: "Show" } });
  await started;
  await assert.rejects(h.service.searchSources("alice", 1, { search: { expectedTitle: "Another" } }), /正在执行或检查/);
  await assert.rejects(h.service.save("alice", { id: 1, enabled: true }), /正在执行或检查/);
  await assert.rejects(h.service.runNow("alice", 1), /正在执行或检查/);
  release(); await assert.rejects(search, /search failed/);
  options.onSearch = undefined; options.searchError = undefined; options.candidates = [];
  const result = await h.service.searchSources("alice", 1, { search: { expectedTitle: "New Work" } });
  assert.equal(result.candidates.length, 0); assert.equal(h.searches.length, 2);
  assert.equal(h.updates.length + h.reads.length + h.saves.length + h.actions.length, 0);
  assert.equal(JSON.stringify(h.row.toJSON()), before);
});

test("candidate-search controller passes the owner, ID and raw temporary search request to validation", async () => {
  const calls = [], responses = [];
  const { AutomationController } = load("../src/controllers/automation.ts", { inversify: { injectable: () => () => {}, inject: () => () => {} }, "../core/types": { TYPES: {} }, "../services/ActionService": { ActionService: class {} }, "../services/SubscriptionService": { SubscriptionService: class {} } });
  const controller = new AutomationController({}, { searchSources: async (...args) => { calls.push(args); return { candidates: [] }; } });
  const body = { search: { keyword: "", expectedTitle: "Show", season: 0 } };
  controller.searchSubscriptionSources({ user: { userId: "alice" }, params: { id: "1" }, body }, { json(value) { responses.push(value); } });
  await new Promise(setImmediate);
  assert.deepEqual(calls, [["alice", 1, body]]); assert.equal(responses[0].code, 0);
});

test("automatic candidate search requires every source to be explicitly invalid", async () => {
  const protection = { ...sources.defaultSourceProtection(), search: { enabled: true, keyword: "Show", expectedTitle: "Show" } };
  const invalid = harness({ sourceProtection: protection }, { data: { main: new sources.QuarkShareReadError("invalid", "invalid") } });
  await invalid.service.checkSources("alice", 1); assert.equal(invalid.searches.length, 1);
  assert.notEqual(invalid.searches[0].preserveSearchHits, true);
  assert.equal(invalid.row.sourceHealth.candidates.length, 1); assert.equal(invalid.row.sourceProtection.search.enabled, true);
  const unknown = harness({ sourceProtection: protection }, { data: { main: new Error("timeout") } });
  await unknown.service.checkSources("alice", 1); assert.equal(unknown.searches.length, 0);
  assert.equal(invalid.saves.length + unknown.saves.length, 0);
});

test("sourceHealth and progress are server-owned and a real primary change preserves the cursor", async () => {
  const h = harness({ episodeCursor: 12, knownFileIds: ["old"], lastSuccessfulScanAt: new Date(0), sourceHealth: { activeSourceId: "primary", sources: [{ id: "primary", status: "healthy" }], lastScannedSourceKey: "main:0" } });
  await h.service.save("alice", { id: 1, shareUrl: "https://pan.quark.cn/s/new", sourceHealth: { lastScannedSourceKey: "new:0" }, episodeCursor: 9999, knownFileIds: [] });
  assert.equal(h.row.episodeCursor, 12); assert.deepEqual(h.row.knownFileIds, ["old"]);
  assert.equal(h.row.sourceHealth.lastScannedSourceKey, "main:0"); assert.equal(h.row.sourceHealth.activeSourceId, undefined); assert.equal(h.row.sourceHealth.sources.length, 0);
});

test("editing only a source folder clears stale health while unchanged form submissions preserve check timing", async () => {
  const checkedAt = "2026-11-14T00:00:00.000Z";
  const h = harness({ sourceHealth: { checkedAt, sources: [{ id: "primary", status: "healthy" }], activeSourceId: "primary", nextCheckAt: "2026-11-14T06:00:00.000Z" }, sourceProtection: { ...sources.defaultSourceProtection(), mode: "periodic" } });
  await h.service.save("alice", { id: 1, shareUrl: h.row.shareUrl, sourceProtection: h.row.sourceProtection });
  assert.equal(h.row.sourceHealth.checkedAt, checkedAt); assert.equal(h.row.sourceHealth.activeSourceId, "primary");
  await h.service.save("alice", { id: 1, sourceFolderId: "new-folder" });
  assert.equal(h.row.sourceHealth.checkedAt, undefined); assert.equal(h.row.sourceHealth.activeSourceId, undefined); assert.equal(h.row.sourceHealth.sources.length, 0);
  assert.equal(h.row.sourceHealth.lastScannedSourceKey, "main:0");
});

test("changing a source cannot silently bypass an uncertain transfer safety stop", async () => {
  const h = harness({ enabled: false, status: "submission_unknown", lastError: "人工核对" });
  await h.service.save("alice", { id: 1, shareUrl: "https://pan.quark.cn/s/newshare" });
  assert.equal(h.row.status, "submission_unknown");
  await assert.rejects(h.service.runNow("alice", 1), /人工核对/);
  assert.equal(h.saves.length, 0);
  await h.service.save("alice", { id: 1, enabled: true }); assert.equal(h.row.status, "idle");
});

test("manual run of a paused subscription never silently enables it", async () => {
  const h = harness({ enabled: false });
  await h.service.runNow("alice", 1); assert.equal(h.row.enabled, false);
});

function quarkHarness({ tokenBody, detailBodies, saveBody } = {}) {
  const requests = [], details = detailBodies || [{ status: 200, data: { list: Array.from({ length: 100 }, (_, index) => ({ fid: String(index), file_name: String(index), file_type: 1 })) } }, { status: 200, data: { list: [] } }];
  const api = { interceptors: { request: { use() {} } }, async post(url, body) { requests.push({ method: "POST", url, body }); return { data: url.includes("/save?") ? saveBody : tokenBody || { status: 200, data: { stoken: "fixture-stoken" } } }; }, async get(url, config) { requests.push({ method: "GET", url, config }); return { data: details.shift() }; } };
  const { QuarkService } = load("../src/services/QuarkService.ts", { axios: { AxiosHeaders: { from: (value) => value } }, inversify: { injectable: () => () => {} }, "../utils/logger": { logger: { error() {} } }, "../utils/axiosInstance": { createAxiosInstance: () => api }, "../models/UserSetting": { __esModule: true, default: {} }, "../models/GlobalSetting": { __esModule: true, default: {} }, "../utils/secret": { decryptSecret: (value) => value }, "../utils/subscriptionSources": sources });
  return { service: new QuarkService(), requests };
}

test("light health reads use a token plus one selected-directory page; real scans still paginate", async () => {
  const light = quarkHarness();
  const result = await light.service.getShareInfo("main", "code", { firstPageOnly: true, parentFid: "selected-folder" });
  assert.equal(result.data.list.length, 100); assert.equal(light.requests.length, 2);
  assert.equal(light.requests[1].config.params.pdir_fid, "selected-folder");
  const full = quarkHarness(); await full.service.getShareInfo("main");
  assert.equal(full.requests.length, 3); assert.equal(full.requests[2].config.params._page, "2");
});

test("a later page failure cannot return a misleading partial successful scan", async () => {
  const h = quarkHarness({ detailBodies: [{ status: 200, data: { list: Array.from({ length: 100 }, (_, index) => ({ fid: String(index), file_name: "file", file_type: 1 })) } }, { status: 503, message: "temporary provider failure" }] });
  await assert.rejects(h.service.getShareInfo("main"), (error) => error instanceof sources.QuarkShareReadError && error.sourceStatus === "unknown");
});

test("share-token rejection retains safe provider classification and explicit save rejection is never success", async () => {
  const invalid = quarkHarness({ tokenBody: { status: 400, message: "分享已失效 secret-detail" } });
  await assert.rejects(invalid.service.getShareInfo("main"), (error) => error instanceof sources.QuarkShareReadError && error.sourceStatus === "invalid" && !error.message.includes("secret"));
  const rejected = quarkHarness({ saveBody: { status: 400, code: 123, message: "private provider detail" } });
  await assert.rejects(rejected.service.saveSharedFile({ shareCode: "main", folderId: "destination", fids: ["file"], fidTokens: ["inert"] }), sources.QuarkSaveRejectedError);
  assert.equal(rejected.requests.length, 1);
});

test("shared-file save requires explicit accepted envelope and a valid task ID", async () => {
  for (const saveBody of [{}, { status: 200 }, { code: 0, data: {} }, { status: 200, data: { task_id: {} } }, { status: 200, data: { task_id: 0 } }, { data: { task_id: "task" } }]) {
    const h = quarkHarness({ saveBody });
    await assert.rejects(h.service.saveSharedFile({ shareCode: "main", folderId: "destination", fids: ["file"], fidTokens: ["inert"] }), (error) => !(error instanceof sources.QuarkSaveRejectedError));
    assert.equal(h.requests.length, 1);
  }
});

test("shared-file completion requires the exact task ID and a successful task-query envelope", async () => {
  for (const detail of [{ status: 200, data: { task_id: "other", status: 2 } }, { status: 503, data: { task_id: "task", status: 2 } }, { data: { task_id: "task", status: 2 } }, { status: 200, data: { status: 2 } }]) {
    const h = quarkHarness({ saveBody: { status: 200, data: { task_id: "task" } }, detailBodies: Array(30).fill(detail) });
    await assert.rejects(h.service.saveSharedFile({ shareCode: "main", folderId: "destination", fids: ["file"], fidTokens: ["inert"] }), (error) => !(error instanceof sources.QuarkSaveRejectedError));
    assert.equal(h.requests.filter((request) => request.method === "POST").length, 1);
  }
  for (const data of [{ task_id: "task", status: 2 }, { task: { task_id: "task", status: 2 } }, [{ task_id: "other", status: 2 }, { task_id: "task", status: 2 }]]) {
    const h = quarkHarness({ saveBody: { status: 200, code: 0, data: { task_id: "task" } }, detailBodies: [{ status: 200, code: 0, data }] });
    const result = await h.service.saveSharedFile({ shareCode: "main", folderId: "destination", fids: ["file"], fidTokens: ["inert"] });
    assert.equal(result.data.task_id, "task"); assert.equal(h.requests.length, 2);
  }
});
