import { createHash, randomUUID } from "node:crypto";
import { Op } from "sequelize";
import QuarkOfflineJob from "../models/QuarkOfflineJob";
import AutomationAction from "../models/AutomationAction";
import { ActionService } from "./ActionService";
import { QuarkOfflineService } from "./QuarkOfflineService";
import { QuarkOfflineError } from "./quark/QuarkOfflineAdapter";
import type { QuarkOfflineTask } from "./quark/QuarkOfflineAdapter";

export class OfflineJobError extends Error {
  constructor(readonly code: "AUTH_REQUIRED" | "INVALID_JOB_REQUEST" | "ACTION_UNAVAILABLE" | "JOB_UNAVAILABLE" | "IDEMPOTENCY_CONFLICT" | "TOO_MANY_JOBS") { super(code); }
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const active = ["submitting", "queued", "downloading"];

/** Persistent orchestration. Provider tokens and credentials are never stored in jobs. */
export class QuarkOfflineJobService {
  private timer?: ReturnType<typeof setInterval>;
  private ticking = false;
  private inFlight = new Set<string>();
  private creating = new Map<string, Promise<any>>();
  constructor(private readonly offline: QuarkOfflineService, private readonly deps = {
    jobs: QuarkOfflineJob, actions: AutomationAction, executor: new ActionService(), now: Date.now,
  }) {}

  async start(): Promise<void> {
    if (this.timer) return;
    // A crash may happen after the provider accepted a submission or webhook. Never replay those writes.
    await this.deps.jobs.update({ status: "submission_unknown", actionStatus: "none" }, { where: { status: "submitting" } });
    await this.deps.jobs.update({ actionStatus: "uncertain" }, { where: { actionStatus: "running" } });
    this.timer = setInterval(() => { void this.tick().catch(() => undefined); }, 5000);
    this.timer.unref?.();
    void this.tick().catch(() => undefined);
  }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = undefined; }

  async create(userId: string | undefined, input: unknown): Promise<ReturnType<QuarkOfflineJobService["publicJob"]>> {
    this.requireUser(userId);
    const request = this.validate(input);
    const key = userId + ":" + request.idempotencyKey;
    const pending = this.creating.get(key);
    if (pending) { await pending; return this.create(userId, input); }
    const promise = this.createOnce(userId, request);
    this.creating.set(key, promise);
    try { return await promise; } finally { this.creating.delete(key); }
  }

  private async createOnce(userId: string, request: ReturnType<QuarkOfflineJobService["validate"]>) {
    const requestHash = createHash("sha256").update(JSON.stringify(request)).digest("hex");
    const existing = await this.deps.jobs.findOne({ where: { userId, idempotencyKey: request.idempotencyKey } });
    if (existing) {
      if (existing.requestHash !== requestHash) throw new OfflineJobError("IDEMPOTENCY_CONFLICT");
      return this.publicJob(existing);
    }
    const preview = this.offline.resolvePreviewForUser(userId, request.previewId);
    const allowed = new Set(preview.files.map((file) => file.id));
    if (request.selectedFileIds.some((id) => !allowed.has(id))) throw new OfflineJobError("INVALID_JOB_REQUEST");
    if (request.actionId !== null) {
      const action = await this.deps.actions.findOne({ where: { id: request.actionId, userId, enabled: true, trigger: "save_success" } });
      if (!action) throw new OfflineJobError("ACTION_UNAVAILABLE");
    }
    if (await this.deps.jobs.count({ where: { userId, status: { [Op.in]: active } } }) >= 20) throw new OfflineJobError("TOO_MANY_JOBS");
    const adapter = await this.offline.createForUser(userId);
    let job: QuarkOfflineJob;
    try {
      job = await this.deps.jobs.create({ id: randomUUID(), userId, idempotencyKey: request.idempotencyKey, requestHash,
        infoHash: preview.infoHash, title: preview.title, targetFolderId: request.targetFolderId,
        selectedFileCount: request.selectedFileIds.length, status: "submitting", actionId: request.actionId,
        actionStatus: request.actionId === null ? "none" : "pending" });
    } catch (error) {
      // The database uniqueness constraint is the final guard against parallel duplicate requests.
      const winner = await this.deps.jobs.findOne({ where: { userId, idempotencyKey: request.idempotencyKey } });
      if (!winner) throw error;
      if (winner.requestHash !== requestHash) throw new OfflineJobError("IDEMPOTENCY_CONFLICT");
      return this.publicJob(winner);
    }
    let taskPersisted = false;
    this.inFlight.add(job.id);
    try {
      const task = await adapter.submit({ providerToken: preview.providerToken, selectedFileIds: request.selectedFileIds,
        targetFolderId: request.targetFolderId, title: preview.title });
      await job.update({ providerTaskId: task.taskId, status: "queued" });
      taskPersisted = true;
      await this.recordTask(job, task);
    } catch (error) {
      if (taskPersisted) {
        // A known task can be queried safely even if its first status write failed.
        await job.update({ status: "queued", actionStatus: request.actionId === null ? "none" : "pending" });
      } else {
        const rejected = error instanceof QuarkOfflineError && ["UPSTREAM_REJECTED", "INVALID_SELECTION", "INVALID_SUBMIT_REQUEST"].includes(error.code);
        await job.update({ status: rejected ? "failed" : "submission_unknown", actionStatus: "none" });
      }
    } finally { this.inFlight.delete(job.id); }
    return this.publicJob(job);
  }

  async list(userId: string | undefined) {
    this.requireUser(userId);
    const jobs = await this.deps.jobs.findAll({ where: { userId }, order: [["createdAt", "DESC"]], limit: 100 });
    return jobs.map((job) => this.publicJob(job));
  }
  async get(userId: string | undefined, id: unknown) {
    this.requireUser(userId);
    if (typeof id !== "string" || !uuid.test(id)) throw new OfflineJobError("JOB_UNAVAILABLE");
    const job = await this.deps.jobs.findOne({ where: { id, userId } });
    if (!job) throw new OfflineJobError("JOB_UNAVAILABLE");
    return this.publicJob(job);
  }

  /** Browser-independent worker; each task and action has a single in-process owner. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const jobs = await this.deps.jobs.findAll({ where: { [Op.or]: [
        { status: { [Op.in]: ["queued", "downloading"] }, nextPollAt: { [Op.lte]: new Date(this.deps.now()) } },
        { status: "completed", actionStatus: "pending" },
      ] }, order: [["nextPollAt", "ASC"]], limit: 30 });
      for (const job of jobs) {
        if (this.inFlight.size >= 4) break;
        if (this.inFlight.has(job.id)) continue;
        this.inFlight.add(job.id);
        void this.processJob(job).catch(() => undefined).finally(() => this.inFlight.delete(job.id));
      }
    } finally { this.ticking = false; }
  }

  private async processJob(job: QuarkOfflineJob): Promise<void> {
    if (job.status !== "completed") {
      // Advance before networking so failures cannot create a tight polling loop.
      await job.update({ nextPollAt: new Date(this.deps.now() + 15000) });
      if (!job.providerTaskId) return;
      try {
        const adapter = await this.offline.createForUser(job.userId);
        await this.recordTask(job, await adapter.poll(job.providerTaskId));
      } catch { return; }
    }
    if (job.status === "completed" && job.actionStatus === "pending" && job.actionId !== null) {
      const [claimed] = await this.deps.jobs.update({ actionStatus: "running" }, { where: { id: job.id, status: "completed", actionStatus: "pending" } });
      if (!claimed) return;
      try {
        await this.deps.executor.execute(job.actionId, job.userId, "save_success", {
          title: job.title, cloudType: "quark", savePathId: job.targetFolderId,
          resource: { source: "magnet", infoHash: job.infoHash, savedFileIds: job.savedFileIds, selectedFileCount: job.selectedFileCount },
          offlineJobId: job.id,
        });
        await job.update({ actionStatus: "succeeded" });
      } catch { await job.update({ actionStatus: "failed" }); }
    }
  }

  private async recordTask(job: QuarkOfflineJob, task: QuarkOfflineTask): Promise<void> {
    if (task.taskId !== job.providerTaskId || task.state === "unknown") return;
    await job.update({ status: task.state, progress: task.state === "completed" ? 100 : (task.progress ?? job.progress),
      savedFileIds: task.savedFileIds ?? job.savedFileIds, nextPollAt: new Date(this.deps.now() + 5000),
      ...(["failed", "cancelled"].includes(task.state) ? { actionStatus: "none" as const } : {}) });
  }

  private publicJob(job: QuarkOfflineJob) {
    const messages: Record<string, string> = { submitting: "正在提交夸克转存任务", queued: "等待夸克处理，完成后会自动更新",
      downloading: "夸克正在将资源保存到网盘", completed: "资源已保存到夸克网盘", failed: "夸克转存失败，请检查账号权限或资源后重新解析",
      cancelled: "夸克转存任务已取消", submission_unknown: "提交结果无法确认，请先检查夸克目标目录，避免重复转存" };
    const actionMessages: Record<string, string> = { pending: "；转存完成后将触发动作", running: "；正在执行后续动作",
      succeeded: "；后续动作执行成功", failed: "；后续动作失败，请查看动作日志", uncertain: "；动作执行结果无法确认，请检查动作日志和目标任务，避免重复触发" };
    return { id: job.id, infoHash: job.infoHash, magnet: /^[0-9a-f]{40}$/i.test(job.infoHash) ? `magnet:?xt=urn:btih:${job.infoHash.toLowerCase()}` : null, title: job.title, targetFolderId: job.targetFolderId,
      selectedFileCount: job.selectedFileCount, status: job.status, progress: job.progress, actionStatus: job.actionStatus,
      message: messages[job.status] + (actionMessages[job.actionStatus] || ""), createdAt: job.createdAt, updatedAt: job.updatedAt };
  }

  private validate(input: unknown) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new OfflineJobError("INVALID_JOB_REQUEST");
    const value = input as Record<string, unknown>;
    if (typeof value.previewId !== "string" || !uuid.test(value.previewId) || typeof value.idempotencyKey !== "string" || !uuid.test(value.idempotencyKey)
      || typeof value.targetFolderId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(value.targetFolderId)
      || !Array.isArray(value.selectedFileIds) || value.selectedFileIds.length < 1 || value.selectedFileIds.length > 10000
      || value.selectedFileIds.some((id) => typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id))
      || new Set(value.selectedFileIds).size !== value.selectedFileIds.length
      || (value.actionId !== undefined && value.actionId !== null && (!Number.isSafeInteger(value.actionId) || Number(value.actionId) < 1))) throw new OfflineJobError("INVALID_JOB_REQUEST");
    return { previewId: value.previewId, idempotencyKey: value.idempotencyKey, targetFolderId: value.targetFolderId,
      selectedFileIds: [...value.selectedFileIds as string[]].sort(), actionId: value.actionId == null ? null : value.actionId as number };
  }
  private requireUser(userId: string | undefined): asserts userId is string {
    if (typeof userId !== "string" || !userId.trim() || userId.length > 128) throw new OfflineJobError("AUTH_REQUIRED");
  }
}
