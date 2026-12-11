import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import vm from "node:vm";
import crypto from "node:crypto";
import { createRequire } from "node:module";
const ts = createRequire(new URL("../../frontend/package.json", import.meta.url))("typescript");
const Op = { in: Symbol("in"), or: Symbol("or"), lte: Symbol("lte") };
const previewId = "11111111-1111-4111-a111-111111111111";
const key = "22222222-2222-4222-a222-222222222222";
const request = { previewId, idempotencyKey: key, selectedFileIds: ["0"], targetFolderId: "destination" };
class QuarkOfflineError extends Error { constructor(code) { super("Cookie=private"); this.code = code; } }
function harness(options = {}) {
  const rows = [], calls = { submits: 0, polls: 0, actions: 0 };
  const now = () => options.time ?? Date.UTC(2026, 10, 14);
  const matches = (row, where) => Reflect.ownKeys(where).every(k => {
    if (k === Op.or) return where[k].some(w => matches(row, w));
    const value = where[k];
    if (value && typeof value === "object" && !(value instanceof Date)) {
      if (Op.in in value) return value[Op.in].includes(row[k]);
      if (Op.lte in value) return new Date(row[k]) <= value[Op.lte];
    }
    return row[k] === value;
  });
  const jobs = {
    findOne: async ({ where }) => rows.find(r => matches(r, where)) ?? null,
    findAll: async ({ where }) => rows.filter(r => matches(r, where)),
    count: async ({ where }) => rows.filter(r => matches(r, where)).length,
    create: async value => {
      const row = { providerTaskId: null, savedFileIds: [], progress: 0, actionStatus: "none", actionId: null, nextPollAt: new Date(now()), createdAt: new Date(now()), updatedAt: new Date(now()), ...value,
        async update(patch) {
          if (options.failTaskRecord && patch.savedFileIds) { options.failTaskRecord = false; throw new Error("transient database failure"); }
          Object.assign(this, patch, { updatedAt: new Date(now()) });
          if (patch.providerTaskId && options.onTaskPersist) await options.onTaskPersist();
          return this;
        } };
      rows.push(row); return row;
    },
    update: async (patch, { where }) => { const found = rows.filter(r => matches(r, where)); for (const r of found) await r.update(patch); return [found.length]; },
  };
  const deps = {
    "node:crypto": crypto, sequelize: { Op },
    "../models/QuarkOfflineJob": { __esModule: true, default: jobs },
    "../models/AutomationAction": { __esModule: true, default: {} },
    "./ActionService": { ActionService: class {} }, "./QuarkOfflineService": {},
    "./quark/QuarkOfflineAdapter": { QuarkOfflineError },
  };
  const source = fs.readFileSync(new URL("../src/services/QuarkOfflineJobService.ts", import.meta.url), "utf8");
  const module = { exports: {} };
  const timers = [];
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { target: 7, module: 1, esModuleInterop: true } }).outputText, {
    module, exports: module.exports, Date, Set, Map, Promise, setInterval: (fn) => { timers.push(fn); return { unref() {} }; }, clearInterval() {},
    require: name => { if (!(name in deps)) throw new Error(name); return deps[name]; },
  });
  const offline = {
    resolvePreviewForUser: (user, id) => { if (user !== "alice" || id !== previewId || options.expired) throw new Error("PREVIEW_UNAVAILABLE");
      return { providerToken: "private-token", files: [{ id: "0" }, { id: "3" }], title: "fixture", infoHash: "a".repeat(40) }; },
    createForUser: async () => ({
      submit: async () => { calls.submits++; if (options.submitError) throw new QuarkOfflineError(options.submitError); return { taskId: "task-1", state: options.initialState ?? "queued" }; },
      poll: async () => { calls.polls++; return options.task ?? { taskId: "task-1", state: "completed", savedFileIds: ["saved-file"] }; },
    }),
  };
  const service = new module.exports.QuarkOfflineJobService(offline, { jobs, now,
    actions: { findOne: async ({ where }) => !options.invalidAction && where.userId === "alice" && where.trigger === "save_success" ? { id: 5 } : null },
    executor: { execute: async (...args) => { calls.actions++; calls.actionArgs = args; if (options.actionError) throw new Error("secret"); } },
  });
  return { service, rows, calls, jobs, timers, options };
}
async function work(h) { h.options.time = (h.options.time ?? Date.UTC(2026, 10, 14)) + 20000; await h.service.tick(); await new Promise(setImmediate); }

test("submission is owner-bound, validates selected leaves, and has no credential fields", async () => {
  const h = harness();
  await assert.rejects(h.service.create(undefined, request), e => e.code === "AUTH_REQUIRED");
  for (const patch of [{ selectedFileIds: [] }, { selectedFileIds: ["0", "0"] }, { selectedFileIds: ["999"] }, { targetFolderId: "../bad" }, { actionId: "5" }]) {
    await assert.rejects(h.service.create("alice", { ...request, ...patch }));
  }
  assert.equal(h.calls.submits, 0);
  const job = await h.service.create("alice", request);
  assert.equal(job.status, "queued");
  assert.doesNotMatch(JSON.stringify(job), /private|providerTask|requestHash|idempotency/);
  assert.doesNotMatch(JSON.stringify(h.rows), /private-token/);
  assert.equal((await h.service.list("bob")).length, 0);
  await assert.rejects(h.service.get("bob", job.id), e => e.code === "JOB_UNAVAILABLE");
});
test("concurrent identical submissions use one provider call; changed content conflicts even after preview expiry", async () => {
  const h = harness();
  const jobs = await Promise.all([h.service.create("alice", request), h.service.create("alice", request)]);
  assert.equal(jobs[0].id, jobs[1].id); assert.equal(h.calls.submits, 1);
  h.options.expired = true;
  assert.equal((await h.service.create("alice", request)).id, jobs[0].id);
  await assert.rejects(h.service.create("alice", { ...request, selectedFileIds: ["3"] }), e => e.code === "IDEMPOTENCY_CONFLICT");
});

test("job responses derive a canonical magnet from saved v1 hashes without a migration", async () => {
  const h = harness();
  const created = await h.service.create("alice", request);
  assert.equal(created.magnet, "magnet:?xt=urn:btih:" + "a".repeat(40));
  h.rows[0].infoHash = "ABCDEF0123456789ABCDEF0123456789ABCDEF01";
  const expected = "magnet:?xt=urn:btih:abcdef0123456789abcdef0123456789abcdef01";
  assert.equal((await h.service.get("alice", created.id)).magnet, expected);
  assert.equal((await h.service.list("alice"))[0].magnet, expected);
  for (const infoHash of ["legacy-invalid", "a".repeat(39), "a".repeat(41), "a".repeat(40) + "&tr=https://tracker.invalid"]) {
    h.rows[0].infoHash = infoHash;
    assert.equal((await h.service.get("alice", created.id)).magnet, null);
  }
  assert.equal((await h.service.list("bob")).length, 0);
  await assert.rejects(h.service.get("bob", created.id), e => e.code === "JOB_UNAVAILABLE");
});
test("uncertain submission is persisted and never automatically retried or triggers actions", async () => {
  const h = harness({ submitError: "SUBMIT_OUTCOME_UNKNOWN" });
  const job = await h.service.create("alice", { ...request, actionId: 5 });
  assert.equal(job.status, "submission_unknown");
  await h.service.create("alice", { ...request, actionId: 5 }); await work(h);
  assert.equal(h.calls.submits, 1); assert.equal(h.calls.actions, 0);
  assert.doesNotMatch(job.message, /private|Cookie/);
});
test("only a confirmed matching completion triggers the selected save_success action once", async () => {
  const h = harness();
  await h.service.create("alice", { ...request, actionId: 5 });
  assert.equal(h.calls.actions, 0);
  await work(h); await work(h);
  assert.equal(h.calls.actions, 1); assert.equal(h.rows[0].actionStatus, "succeeded");
  assert.deepEqual(h.calls.actionArgs.slice(0, 3), [5, "alice", "save_success"]);
  assert.equal(h.calls.actionArgs[3].savePathId, "destination");
  assert.equal(h.calls.actionArgs[3].resource.savedFileIds[0], "saved-file");
});
test("missing task, mismatched ID, progress alone, failure and cancellation never trigger action", async () => {
  for (const task of [{ taskId: "task-1", state: "unknown", progress: 100 }, { taskId: "other", state: "completed" },
    { taskId: "task-1", state: "downloading", progress: 100 }, { taskId: "task-1", state: "failed" }, { taskId: "task-1", state: "cancelled" }]) {
    const h = harness({ task }); await h.service.create("alice", { ...request, actionId: 5 }); await work(h);
    assert.equal(h.calls.actions, 0); assert.notEqual(h.rows[0].status, "completed");
  }
});
test("restart resumes queued jobs but does not replay stranded submission or action writes", async () => {
  const h = harness();
  await h.service.create("alice", { ...request, actionId: 5 });
  await h.jobs.create({ id: crypto.randomUUID(), userId: "alice", status: "submitting", actionStatus: "pending" });
  await h.jobs.create({ id: crypto.randomUUID(), userId: "alice", status: "completed", actionStatus: "running" });
  await h.service.start(); await work(h); await work(h); h.service.stop();
  assert.equal(h.rows[1].status, "submission_unknown"); assert.equal(h.rows[2].actionStatus, "uncertain");
  assert.equal(h.calls.submits, 1); assert.equal(h.calls.actions, 1);
});
test("invalid action is rejected before provider submit, action failure cannot repeat", async () => {
  const invalid = harness({ invalidAction: true });
  await assert.rejects(invalid.service.create("alice", { ...request, actionId: 5 }), e => e.code === "ACTION_UNAVAILABLE");
  assert.equal(invalid.calls.submits, 0);
  const h = harness({ actionError: true }); await h.service.create("alice", { ...request, actionId: 5 });
  await work(h); await work(h); assert.equal(h.rows[0].actionStatus, "failed"); assert.equal(h.calls.actions, 1);
});
test("worker cannot race the initial provider status write and downgrade immediate completion", async () => {
  const h = harness({ initialState: "completed", task: { taskId: "task-1", state: "downloading" } });
  h.options.onTaskPersist = async () => { await h.service.tick(); await new Promise(setImmediate); };
  const job = await h.service.create("alice", { ...request, actionId: 5 });
  assert.equal(h.calls.polls, 0); assert.equal(job.status, "completed");
  await work(h); assert.equal(h.calls.actions, 1);
});
test("persisted provider task survives an initial status write failure without resubmission", async () => {
  const h = harness({ failTaskRecord: true });
  const job = await h.service.create("alice", { ...request, actionId: 5 });
  assert.equal(job.status, "queued"); assert.equal(job.actionStatus, "pending");
  await work(h);
  assert.equal(h.calls.submits, 1); assert.equal(h.rows[0].status, "completed"); assert.equal(h.calls.actions, 1);
});
