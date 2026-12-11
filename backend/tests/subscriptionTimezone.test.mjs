import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const projectRoot = fileURLToPath(new URL("../../", import.meta.url));
const reports = new Map();

// Execute the real service in separate processes: changing TZ in the test
// runner could otherwise affect unrelated tests or depend on the host timezone.
async function scenarios() {
  const fs = require("node:fs");
  const vm = require("node:vm");
  const path = require("node:path");
  const { pathToFileURL } = require("node:url");
  const root = process.argv[1];
  const ts = require(path.join(root, "frontend/node_modules/typescript"));
  const source = fs.readFileSync(path.join(root, "backend/src/services/SubscriptionService.ts"), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS,
    esModuleInterop: true, experimentalDecorators: true, emitDecoratorMetadata: true,
  } }).outputText;
  const fixedNow = Date.parse("2026-11-14T12:00:00Z");
  const NativeDate = Date;
  class FixedDate extends NativeDate {
    constructor(...args) { super(...(args.length ? args : [fixedNow])); }
    static now() { return fixedNow; }
  }
  const externalCalls = [];
  const prohibited = (operation) => (..._args) => {
    externalCalls.push(operation);
    throw new Error("Unexpected external operation: " + operation);
  };
  const sourceUtilities = await import(pathToFileURL(path.join(root, "backend/src/utils/subscriptionSources.ts")));
  const { formatLocalDateTime } = await import(pathToFileURL(path.join(root, "frontend/src/utils/datetime.ts")));
  const updates = [];
  const fixtures = [
    { id: 1, enabled: true, runAt: "03:30", runWeek: "*", status: "idle" },
    { id: 2, enabled: false, runAt: "03:30", runWeek: "*", status: "submission_unknown" },
    { id: 3, enabled: true, runAt: "", runWeek: "*", status: "failed" },
    { id: 4, enabled: true, runAt: "00:15", runWeek: "0", status: "failed" },
  ].map((entry) => ({
    userId: "timezone-fixture", intervalMinutes: 90,
    nextRunAt: new NativeDate("2026-11-15T03:30:00Z"),
    knownFileIds: ["already-saved"], knownFileVersions: { "already-saved": "v1" },
    episodeCursor: 12, lastRunAt: new NativeDate("2026-11-13T01:00:00Z"),
    lastSuccessfulScanAt: new NativeDate("2026-11-13T01:00:00Z"),
    lastError: "keep-existing-error",
    sourceProtection: sourceUtilities.defaultSourceProtection(),
    sourceHealth: { sources: [] },
    ...entry,
    async update(patch) { updates.push({ id: this.id, patch }); Object.assign(this, patch); return this; },
  }));
  const dependencies = {
    inversify: { injectable: () => () => {}, inject: () => () => {} },
    axios: { post: prohibited("http") },
    "../core/types": { TYPES: {} },
    "../models/QuarkSubscription": { __esModule: true, default: {
      findAll: async ({ where }) => fixtures.filter((row) => row.enabled === where.enabled),
      findOne: async ({ where }) => fixtures.find((row) => row.id === where.id && row.userId === where.userId),
    } },
    "../models/QuarkSubscriptionLog": { __esModule: true, default: { create: prohibited("log write") } },
    "../models/AutomationAction": { __esModule: true, default: {} },
    "../models/UserSetting": { __esModule: true, default: { findOne: prohibited("credentials") } },
    "../models/GlobalSetting": { __esModule: true, default: { findOne: prohibited("global credentials") } },
    "./QuarkService": { QuarkService: class { constructor() { prohibited("quark constructor")(); } } },
    "./ActionService": { ActionService: class {} },
    "../utils/secret": { decryptSecret: prohibited("secret decryption") },
    "../utils/subscriptionPolicy": { selectSubscriptionFiles: prohibited("file selection") },
    "../utils/subscriptionSources": sourceUtilities,
    "../utils/logger": { logger: { error: prohibited("unexpected error") } },
    "../config/database": { __esModule: true, default: {} },
    "./SubscriptionSourceSearchService": { SubscriptionSourceSearchService: class {}, normalizeManualSourceSearchRequest: prohibited("source search") },
  };
  const module = { exports: {} };
  vm.runInNewContext(compiled, {
    module, exports: module.exports, Date: FixedDate, Error, URL,
    setInterval: prohibited("scheduler timer"),
    require(name) {
      if (!(name in dependencies)) throw new Error("Unexpected dependency: " + name);
      return dependencies[name];
    },
  });
  const service = new module.exports.SubscriptionService(
    { saveSharedFile: prohibited("quark save") }, { execute: prohibited("automation action") },
  );
  const calculate = (schedule, fromText) => {
    const from = new NativeDate(fromText);
    const before = JSON.stringify({ schedule, from });
    const next = service.nextRun(schedule, from);
    return { iso: next.toISOString(), local: formatLocalDateTime(next),
      inputUnchanged: before === JSON.stringify({ schedule, from }) };
  };
  const daily = { runAt: "03:30", runWeek: "*", intervalMinutes: 90 };
  const sunday = { runAt: "00:15", runWeek: "0", intervalMinutes: 90 };
  const before = JSON.parse(JSON.stringify(fixtures));
  const calculations = {
    daily: calculate(daily, "2026-11-14T12:00:00Z"),
    elapsedDaily: calculate(daily, "2026-11-14T20:00:00Z"),
    sundayMidnight: calculate(sunday, "2026-11-14T16:00:00Z"),
    elapsedSunday: calculate(sunday, "2026-11-14T16:30:00Z"),
    interval: calculate({ runAt: "", runWeek: "*", intervalMinutes: 90 }, "2026-11-14T12:00:00Z"),
    minimumInterval: calculate({ runAt: "", runWeek: "*", intervalMinutes: 1 }, "2026-11-14T12:00:00Z"),
    allowedSunday: service.isAllowedWeekday(sunday, new NativeDate("2026-11-14T16:00:00Z")),
    allowedMonday: service.isAllowedWeekday({ runWeek: "1" }, new NativeDate("2026-11-15T16:00:00Z")),
  };
  await service.reconcileDailySchedules();
  return { calculations, before, after: fixtures, updates, externalCalls,
    formatterZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
}

function report(timeZone) {
  if (!reports.has(timeZone)) {
    const code = "(" + scenarios.toString() + ")().then(value => process.stdout.write(JSON.stringify(value))).catch(error => { process.stderr.write(error.stack); process.exitCode = 1; });";
    const output = execFileSync(process.execPath, ["--experimental-strip-types", "-e", code, projectRoot], {
      cwd: projectRoot, env: { ...process.env, TZ: timeZone }, encoding: "utf8", timeout: 30_000,
    });
    reports.set(timeZone, JSON.parse(output));
  }
  return reports.get(timeZone);
}

test("daily subscription clock times produce the correct instants in Shanghai and UTC", () => {
  const shanghai = report("Asia/Shanghai").calculations.daily;
  const utc = report("UTC").calculations.daily;
  assert.equal(shanghai.iso, "2026-11-14T19:30:00.000Z");
  assert.equal(shanghai.local, "2026-11-15 03:30:00");
  assert.equal(utc.iso, "2026-11-15T03:30:00.000Z");
  assert.equal(utc.local, "2026-11-15 03:30:00");
  assert.equal(Date.parse(utc.iso) - Date.parse(shanghai.iso), 8 * 60 * 60 * 1000);
});

test("an elapsed daily clock time moves to the following local calendar day", () => {
  const shanghai = report("Asia/Shanghai").calculations.elapsedDaily;
  const utc = report("UTC").calculations.elapsedDaily;
  assert.equal(shanghai.iso, "2026-11-15T19:30:00.000Z");
  assert.equal(shanghai.local, "2026-11-16 03:30:00");
  assert.equal(utc.iso, "2026-11-15T03:30:00.000Z");
  assert.equal(utc.local, "2026-11-15 03:30:00");
});

test("weekly schedules use the local weekday across midnight and advance a full week when needed", () => {
  const shanghai = report("Asia/Shanghai").calculations;
  const utc = report("UTC").calculations;
  assert.equal(shanghai.sundayMidnight.iso, "2026-11-14T16:15:00.000Z");
  assert.equal(shanghai.sundayMidnight.local, "2026-11-15 00:15:00");
  assert.equal(shanghai.elapsedSunday.iso, "2026-11-21T16:15:00.000Z");
  assert.equal(utc.sundayMidnight.iso, "2026-11-15T00:15:00.000Z");
  assert.equal(utc.elapsedSunday.iso, "2026-11-15T00:15:00.000Z");
  assert.equal(shanghai.allowedSunday, true); assert.equal(utc.allowedSunday, false);
  assert.equal(shanghai.allowedMonday, true); assert.equal(utc.allowedMonday, false);
});

test("interval schedules retain their duration without adding a timezone offset or mutating inputs", () => {
  for (const zone of ["Asia/Shanghai", "UTC"]) {
    const values = report(zone).calculations;
    assert.equal(values.interval.iso, "2026-11-14T13:30:00.000Z");
    assert.equal(values.minimumInterval.iso, "2026-11-14T12:05:00.000Z");
    for (const value of Object.values(values)) if (typeof value === "object") assert.equal(value.inputUnchanged, true);
  }
});

test("startup reconciliation only adjusts enabled daily times and preserves progress and pause states", () => {
  for (const zone of ["Asia/Shanghai", "UTC"]) {
    const { before, after, updates, externalCalls, calculations } = report(zone);
    assert.deepEqual(updates.map(({ id }) => id), [1, 4]);
    for (const { patch } of updates) assert.deepEqual(Object.keys(patch), ["nextRunAt"]);
    assert.equal(after[0].nextRunAt, calculations.daily.iso);
    assert.equal(after[3].nextRunAt, calculations.sundayMidnight.iso);
    for (let index = 0; index < before.length; index += 1) {
      const withoutRunTime = ({ nextRunAt, ...rest }) => rest;
      assert.deepEqual(withoutRunTime(after[index]), withoutRunTime(before[index]));
    }
    assert.deepEqual(after[1], before[1]);
    assert.deepEqual(after[2], before[2]);
    assert.deepEqual(externalCalls, []);
  }
});
