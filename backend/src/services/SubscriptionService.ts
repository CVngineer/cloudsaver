import { injectable, inject } from "inversify";
import axios from "axios";
import { TYPES } from "../core/types";
import QuarkSubscription from "../models/QuarkSubscription";
import QuarkSubscriptionLog, { SubscriptionRunTrigger } from "../models/QuarkSubscriptionLog";
import AutomationAction from "../models/AutomationAction";
import UserSetting from "../models/UserSetting";
import { QuarkService } from "./QuarkService";
import { ActionService } from "./ActionService";
import { decryptSecret } from "../utils/secret";
import GlobalSetting from "../models/GlobalSetting";
import { selectSubscriptionFiles } from "../utils/subscriptionPolicy";
import type { ShareInfoItem } from "../types/cloud";
import { logger } from "../utils/logger";
import sequelize from "../config/database";
import { classifySourceFailure, nextSourceCheck, normalizeSourceProtection, quarkShareId, QuarkSaveRejectedError, sourceKey, type SubscriptionBackupSource, type SubscriptionSourceHealth } from "../utils/subscriptionSources";
import { normalizeManualSourceSearchRequest, SubscriptionSourceSearchService, type SubscriptionSourceSearchConfig } from "./SubscriptionSourceSearchService";

function getPwdId(url: string): string {
  return quarkShareId(url);
}

@injectable()
export class SubscriptionService {
  private timer?: NodeJS.Timeout;
  private running = new Set<number>();
  private ticking = false;

  constructor(@inject(TYPES.QuarkService) private quark: QuarkService, @inject(TYPES.ActionService) private actions: ActionService) {}

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.runDue().catch(() => undefined), 10_000);
    void this.reconcileDailySchedules().catch(() => undefined);
  }

  private async reconcileDailySchedules() {
    // Recalculate daily runs after startup so schedules saved by an older UTC
    // container are aligned with the configured local timezone.
    const items = await QuarkSubscription.findAll({ where: { enabled: true } });
    const now = new Date();
    for (const item of items) {
      await this.withLock(item.id, async () => {
        const current = await QuarkSubscription.findOne({ where: { id: item.id, userId: item.userId } });
        if (current?.enabled && current.runAt && /^\d{1,2}:\d{2}$/.test(current.runAt)) await current.update({ nextRunAt: this.nextRun(current, now) });
      }).catch(() => undefined);
    }
  }

  async list(userId: string) { return QuarkSubscription.findAll({ where: { userId }, order: [["id", "DESC"]] }); }
  async save(userId: string, input: Partial<QuarkSubscription>) {
    if (input.id) return this.withLock(Number(input.id), () => this.saveUnlocked(userId, input));
    return this.saveUnlocked(userId, input);
  }
  private async saveUnlocked(userId: string, input: Partial<QuarkSubscription>) {
    const fields = ["name", "shareUrl", "receiveCode", "sourceFolderId", "sourceFolderName", "nameRegex", "savePathId", "savePathName", "enabled", "intervalMinutes", "runAt", "runWeek", "endDate", "actionId", "taosyncJobId", "policy", "startEpisode"] as const;
    const data: Record<string, any> = { userId };
    for (const key of fields) if (input[key] !== undefined) data[key] = input[key];
    if (data.name !== undefined && !String(data.name).trim()) throw new Error("请填写订阅名称");
    if (data.shareUrl !== undefined) getPwdId(String(data.shareUrl));
    if (data.nameRegex) {
      if (String(data.nameRegex).length > 128) throw new Error("文件名匹配规则不能超过 128 个字符");
      try { new RegExp(data.nameRegex, "i"); } catch { throw new Error("文件名匹配正则格式无效"); }
    }
    if (data.policy && !["all_new", "latest_episode", "after_episode", "since_scan"].includes(data.policy)) throw new Error("追新策略无效");
    const existing = input.id ? await QuarkSubscription.findOne({ where: { id: input.id, userId } }) : null;
    if (input.id && !existing) throw new Error("订阅不存在");
    if (input.sourceProtection !== undefined || data.shareUrl !== undefined) data.sourceProtection = normalizeSourceProtection(input.sourceProtection ?? existing?.sourceProtection, String(data.shareUrl ?? existing?.shareUrl ?? ""));
    if (data.actionId !== undefined && data.actionId !== null) {
      const actionId = Number(data.actionId);
      if (!Number.isInteger(actionId) || actionId < 1) throw new Error("订阅动作无效，请重新选择动作");
      data.actionId = actionId;
      if (!existing || actionId !== Number(existing.actionId)) {
        const action = await AutomationAction.findOne({ where: { id: actionId, userId, enabled: true, trigger: "subscription_new" } });
        if (!action) throw new Error("所选动作不存在、已停用或未设置为“订阅有新增”");
      }
    }
    if (data.startEpisode !== undefined && (!Number.isInteger(data.startEpisode) || data.startEpisode < 0 || data.startEpisode > 99999)) throw new Error("起始集数须为 0–99999 的整数");
    if (data.intervalMinutes !== undefined && (!Number.isInteger(data.intervalMinutes) || data.intervalMinutes < 5)) throw new Error("执行间隔至少为 5 分钟");
    if (data.runAt && !/^(?:[01]?\d|2[0-3]):[0-5]\d$/.test(data.runAt)) throw new Error("每日执行时间格式无效");
    if (data.runWeek && data.runWeek !== "*" && !/^[0-6](?:,[0-6])*$/.test(data.runWeek)) throw new Error("每周执行日格式无效");
    if (input.id) {
      const item = existing!;
      const watchSourceChanged = (input.shareUrl !== undefined && input.shareUrl !== item.shareUrl)
        || (input.sourceFolderId !== undefined && String(input.sourceFolderId) !== item.sourceFolderId);
      const protectionChanged = data.sourceProtection !== undefined && JSON.stringify(data.sourceProtection) !== JSON.stringify(normalizeSourceProtection(item.sourceProtection, item.shareUrl));
      if (watchSourceChanged) {
        // Preserve the cursor and the previous source identity. The first scan of
        // another share safely establishes an ID baseline instead of replaying it.
        data.sourceHealth = { ...(item.sourceHealth || { sources: [] }), lastScannedSourceKey: item.sourceHealth?.lastScannedSourceKey || sourceKey(item) };
        if (!["saving", "submission_unknown"].includes(item.status)) { data.status = "idle"; data.lastError = ""; }
      }
      const scheduleChanged = ["runAt", "runWeek", "intervalMinutes"].some((key) => data[key] !== undefined && data[key] !== item.get(key));
      if (scheduleChanged || watchSourceChanged || (data.enabled === true && !item.enabled)) {
        data.nextRunAt = this.nextRun({ ...item.toJSON(), ...data } as QuarkSubscription, new Date());
      }
      if (protectionChanged || watchSourceChanged || data.nextRunAt) {
        const protection = normalizeSourceProtection(data.sourceProtection ?? item.sourceProtection, String(data.shareUrl ?? item.shareUrl));
        const health = { ...(data.sourceHealth || item.sourceHealth || { sources: [] }) };
        if (protectionChanged || watchSourceChanged) Object.assign(health, { sources: [], activeSourceId: undefined, checkedAt: undefined, candidates: [], message: "来源配置已更新，请重新检测；换源后会安全保留集数进度" });
        health.nextCheckAt = nextSourceCheck(protection, data.nextRunAt ?? item.nextRunAt, protectionChanged || watchSourceChanged ? undefined : health.checkedAt);
        data.sourceHealth = health;
      }
      if (data.enabled === true && ["saving", "submission_unknown"].includes(item.status)) { data.status = "idle"; data.lastError = ""; }
      await item.update(data);
      return item;
    }
    const schedule = { intervalMinutes: 60, runAt: "", runWeek: "*", ...data } as QuarkSubscription;
    if (schedule.runAt) data.nextRunAt = this.nextRun(schedule, new Date());
    data.sourceProtection = normalizeSourceProtection(data.sourceProtection, schedule.shareUrl);
    data.sourceHealth = { sources: [], nextCheckAt: nextSourceCheck(data.sourceProtection, data.nextRunAt) };
    return QuarkSubscription.create(data as any);
  }
  async remove(userId: string, id: number) {
    return this.withLock(id, () => this.removeUnlocked(userId, id));
  }
  private async removeUnlocked(userId: string, id: number) {
    const item = await QuarkSubscription.findOne({ where: { id, userId } });
    if (!item) throw new Error("订阅不存在");
    await sequelize.transaction(async (transaction) => {
      await QuarkSubscriptionLog.destroy({ where: { subscriptionId: item.id, userId }, transaction });
      await item.destroy({ transaction });
    });
    return { message: "订阅及其运行日志已删除" };
  }

  async logs(userId: string, id: number) {
    const item = await QuarkSubscription.findOne({ where: { id, userId }, attributes: ["id"] });
    if (!item) throw new Error("订阅不存在");
    return QuarkSubscriptionLog.findAll({ where: { subscriptionId: id, userId }, order: [["createdAt", "DESC"]], limit: 100 });
  }

  async runNow(userId: string, id: number) {
    return this.runWithLock(userId, id, "manual");
  }

  private async runWithLock(userId: string, id: number, trigger: SubscriptionRunTrigger) {
    return this.withLock(id, () => this.runSubscription(userId, id, trigger));
  }
  private async withLock<T>(id: number, action: () => Promise<T>): Promise<T> {
    if (!Number.isInteger(id) || id < 1) throw new Error("订阅 ID 无效");
    if (this.running.has(id)) throw new Error("此订阅正在执行或检查，请稍后再操作");
    this.running.add(id);
    try { return await action(); }
    finally { this.running.delete(id); }
  }

  async preview(userId: string, input: Partial<QuarkSubscription>) {
    const saved = input.id ? await QuarkSubscription.findOne({ where: { id: input.id, userId } }) : null;
    if (input.id && !saved) throw new Error("订阅不存在");
    const state = { ...(saved?.toJSON() || {}), ...input } as QuarkSubscription;
    const { shareInfo } = await this.readSource(userId, state);
    const sourceChanged = saved && sourceKey(state) !== (saved.sourceHealth?.lastScannedSourceKey || sourceKey(saved));
    const baseline = sourceChanged && (!!saved.lastSuccessfulScanAt || !!saved.knownFileIds?.length) && ["all_new", "since_scan"].includes(state.policy || "all_new");
    const selection = selectSubscriptionFiles(shareInfo.data.list || [], baseline ? { ...state, policy: "since_scan", knownFileIds: [], knownFileVersions: {}, lastSuccessfulScanAt: null } : state);
    if (baseline) selection.explanation = "来源已变更；首次仅建立现有文件基线，不批量重存旧文件，集数游标保留";
    return { files: selection.selected.map(({ fileId, fileName, fileType, updatedAt }) => ({ fileId, fileName, fileType, updatedAt })), matched: selection.matched, explanation: selection.explanation, diagnostics: selection.diagnostics, episodeCursor: Math.max(state.startEpisode || 0, state.episodeCursor || 0), lastSuccessfulScanAt: state.lastSuccessfulScanAt };
  }

  private async readSource(userId: string, item: Pick<Partial<QuarkSubscription>, "shareUrl" | "receiveCode" | "sourceFolderId">, firstPageOnly = false) {
    const setting = await UserSetting.findOne({ where: { userId } });
    const cookie = setting?.quarkCookie || (await GlobalSetting.findOne())?.quarkCookie;
    if (!cookie) throw new Error("请先设置夸克网盘 Cookie");
    const quark = new QuarkService();
    await quark.setCookieValue(decryptSecret(cookie));
    const pwdId = getPwdId(item.shareUrl || "");
    const rootInfo = await quark.getShareInfo(pwdId, item.receiveCode || "", firstPageOnly ? { firstPageOnly: true, parentFid: item.sourceFolderId || "0" } : {});
    const shareInfo = !firstPageOnly && item.sourceFolderId && item.sourceFolderId !== "0"
      ? await quark.getShareChildren(pwdId, rootInfo.data.stoken || "", item.sourceFolderId)
      : rootInfo;
    return { quark, pwdId, rootInfo, shareInfo };
  }

  private configuredSources(item: QuarkSubscription): SubscriptionBackupSource[] {
    return [{ id: "primary", shareUrl: item.shareUrl, receiveCode: item.receiveCode || "", sourceFolderId: item.sourceFolderId || "0", sourceFolderName: item.sourceFolderName || "分享根目录" }, ...normalizeSourceProtection(item.sourceProtection, item.shareUrl).backupSources];
  }

  private async updateSourceHealth(item: QuarkSubscription, states: SubscriptionSourceHealth["sources"], activeSourceId?: string) {
    const checkedAt = new Date().toISOString();
    const protection = normalizeSourceProtection(item.sourceProtection, item.shareUrl);
    const configured = this.configuredSources(item);
    const previous = new Map((item.sourceHealth?.sources || []).map((state) => [state.id, state]));
    for (const state of states) previous.set(state.id, state);
    const health: SubscriptionSourceHealth = { ...(item.sourceHealth || {}), checkedAt, activeSourceId, sources: configured.map((source) => previous.get(source.id) || { id: source.id, status: "unknown", message: "尚未检测该来源", checkedAt: "" }), nextCheckAt: nextSourceCheck(protection, item.nextRunAt, checkedAt), message: activeSourceId ? (activeSourceId === "primary" ? "主来源可读取" : "主来源暂不可读取，已有可用备用来源；运行时将重新确认") : "没有已确认可读取的来源；不会据此自动转存或替换分享" };
    await item.update({ sourceHealth: health });
    if (protection.search.enabled && health.sources.length && health.sources.every((source) => source.status === "invalid")) {
      try { await this.searchItemSources(item); }
      catch { await item.update({ sourceHealth: { ...item.sourceHealth, message: "来源已失效，但候选搜索暂不可用；请稍后手动搜索或添加备用" } }); }
    }
    return item.sourceHealth;
  }

  async checkSources(userId: string, id: number) {
    return this.withLock(id, async () => {
      const item = await QuarkSubscription.findOne({ where: { id, userId } });
      if (!item) throw new Error("订阅不存在");
      return this.checkItemSources(userId, item);
    });
  }

  private async checkItemSources(userId: string, item: QuarkSubscription) {
      const states: SubscriptionSourceHealth["sources"] = [];
      let activeSourceId: string | undefined;
      let authenticationFailed = false;
      for (const source of this.configuredSources(item)) {
        let state: SubscriptionSourceHealth["sources"][number];
        if (authenticationFailed) state = { id: source.id, status: "auth_required", message: "当前夸克 Cookie 不可用，请更新后再检测", checkedAt: new Date().toISOString() };
        else {
          try {
            await this.readSource(userId, source, true);
            state = { id: source.id, status: "healthy", message: "分享及所选目录可读取", checkedAt: new Date().toISOString() };
            activeSourceId ||= source.id;
          } catch (error) {
            const failure = classifySourceFailure(error);
            state = { id: source.id, ...failure, checkedAt: new Date().toISOString() };
            authenticationFailed = failure.status === "auth_required";
          }
        }
        states.push(state);
      }
      return this.updateSourceHealth(item, states, activeSourceId);
  }

  async searchSources(userId: string, id: number, input?: unknown) {
    return this.withLock(id, async () => {
      const item = await QuarkSubscription.findOne({ where: { id, userId } });
      if (!item) throw new Error("订阅不存在");
      const search = normalizeManualSourceSearchRequest(input);
      return this.searchItemSources(item, search, false, true);
    });
  }

  private async searchItemSources(item: QuarkSubscription, override?: SubscriptionSourceSearchConfig, persistCandidates = true, preserveSearchHits = false) {
    const protection = normalizeSourceProtection(item.sourceProtection, item.shareUrl);
    const search = override || { ...protection.search, keyword: protection.search.keyword || protection.search.expectedTitle || item.name };
    const candidates = await new SubscriptionSourceSearchService().search({ search, existingShareUrls: this.configuredSources(item).map((source) => source.shareUrl), preserveSearchHits });
    const checkedAt = new Date().toISOString();
    const message = candidates.length
      ? "已找到 " + candidates.length + (preserveSearchHits ? " 条搜索记录（最多展示 50 条）" : " 个候选（最多展示 50 个）") + (preserveSearchHits ? "。不同链接记录会分别保留，标题差异仅作人工核对提示" : candidates.length < 20 ? "；本次匹配不足 20 个，可缩短关键词或调整年份/季数后重搜" : "") + "。请人工核对作品和目录后添加为备用；未自动替换或转存"
      : "没有找到可确认的候选，请调整关键词或手动添加备用；未自动替换或转存";
    if (persistCandidates) await item.update({ sourceHealth: { ...(item.sourceHealth || { sources: [] }), candidates, message } });
    return { candidates, checkedAt, message };
  }

  private async readAvailableSource(userId: string, item: QuarkSubscription) {
    const states: SubscriptionSourceHealth["sources"] = [];
    for (const source of this.configuredSources(item)) {
      let result: Awaited<ReturnType<SubscriptionService["readSource"]>>;
      try {
        result = await this.readSource(userId, source);
      } catch (error) {
        const failure = classifySourceFailure(error);
        states.push({ id: source.id, ...failure, checkedAt: new Date().toISOString() });
        if (failure.status === "auth_required") { await this.updateSourceHealth(item, states); throw new Error(failure.message); }
        continue;
      }
      states.push({ id: source.id, status: "healthy", message: "分享及所选目录可读取", checkedAt: new Date().toISOString() });
      await this.updateSourceHealth(item, states, source.id);
      return { ...result, source };
    }
    await this.updateSourceHealth(item, states);
    throw new Error(states.some((state) => state.status === "unknown") ? "所有来源暂时无法读取；包含未确认状态，未判定全部失效。请检查网络、提取码或手动检测" : "主来源和所有备用来源均已确认失效，请人工确认候选或添加新的备用分享");
  }

  private async runSubscription(userId: string, id: number, trigger: SubscriptionRunTrigger) {
    const item = await QuarkSubscription.findOne({ where: { id, userId } });
    if (!item) throw new Error("订阅不存在");
    // The scheduler's list is only a hint. Re-read and validate under the shared
    // lock so a pause, expiry or reschedule cannot race a cloud write.
    if (trigger === "scheduled") {
      if (!item.enabled) return { added: 0, skipped: true };
      if (item.endDate && new Date(`${item.endDate}T23:59:59`).getTime() < Date.now()) { await item.update({ enabled: false, status: "expired" }); return { added: 0, skipped: true }; }
      if (item.nextRunAt && new Date(item.nextRunAt).getTime() > Date.now()) return { added: 0, skipped: true };
      if (!this.isAllowedWeekday(item, new Date())) { await item.update({ nextRunAt: this.nextRun(item, new Date()) }); return { added: 0, skipped: true }; }
    }
    if (["saving", "submission_unknown"].includes(item.status)) throw new Error("上次转存结果需要人工核对；请确认网盘后重新启用订阅，再执行");
    let fresh: ShareInfoItem[] = [];
    let transferred = false;
    let saveAttempted = false;
    const originallyEnabled = item.enabled;
    let actionName: string | null = null;
    let actionTriggered = false;
    let actionStatus: "not_configured" | "not_triggered" | "success" | "failed" = item.actionId ? "not_triggered" : "not_configured";
    let actionError = "";
    try {
      if (item.actionId) {
        const action = await AutomationAction.findOne({ where: { id: item.actionId, userId } });
        actionName = action?.name || `动作 #${item.actionId}`;
      }
      const { quark, pwdId, rootInfo, shareInfo, source } = await this.readAvailableSource(userId, item);
      const files = shareInfo.data.list || [];
      const scannedAt = new Date();
      const priorSource = item.sourceHealth?.lastScannedSourceKey || sourceKey(item);
      const switchedSource = sourceKey(source) !== priorSource;
      const baselineAfterSwitch = switchedSource && (!!item.lastSuccessfulScanAt || !!item.knownFileIds?.length) && ["all_new", "since_scan"].includes(item.policy || "all_new");
      const selection = selectSubscriptionFiles(files, baselineAfterSwitch ? { ...item.toJSON(), policy: "since_scan", knownFileIds: [], knownFileVersions: {}, lastSuccessfulScanAt: null } : item);
      if (baselineAfterSwitch) selection.explanation = "已切换备用来源并建立现有文件基线，本次不转存旧文件；下次开始追新，集数游标保持不变。";
      fresh = selection.selected;
      const nextRunAt = this.nextRun(item, scannedAt);
      const progress = { knownFileIds: selection.nextKnownFileIds, knownFileVersions: selection.nextKnownFileVersions, episodeCursor: selection.nextEpisodeCursor, lastSuccessfulScanAt: scannedAt, lastRunAt: scannedAt, nextRunAt, lastError: "", sourceHealth: { ...item.sourceHealth, lastScannedSourceKey: sourceKey(source), nextCheckAt: nextSourceCheck(normalizeSourceProtection(item.sourceProtection, item.shareUrl), nextRunAt, item.sourceHealth?.checkedAt), ...(baselineAfterSwitch ? { message: selection.explanation } : {}) } };
      if (fresh.length === 0) {
        await item.update({ ...progress, status: "no_change" });
        await this.recordRunLog({ item, userId, trigger, status: "no_change", files: [], actionTriggered, actionName, actionStatus, actionError, error: baselineAfterSwitch ? selection.explanation : "" });
        return { added: 0, explanation: selection.explanation };
      }
      // Persist the safety stop before the first cloud write. A crash, timeout or
      // failed progress commit cannot cause a scheduler replay of the same save.
      await item.update({ enabled: false, status: "saving", lastError: "正在提交转存；若任务中断，请先核对网盘结果再恢复订阅" });
      saveAttempted = true;
      const result = await quark.saveSharedFile({ shareCode: rootInfo.data.pwdId || pwdId, receiveCode: rootInfo.data.stoken || "", folderId: item.savePathId, fids: fresh.map((x) => x.fileId), fidTokens: fresh.map((x) => x.fileIdToken || "") });
      transferred = true;
      await item.update({ ...progress, enabled: originallyEnabled, status: "success" });
      const context = { title: item.name, shareUrl: source.shareUrl, sourceFolderId: source.sourceFolderId, sourceFolderName: source.sourceFolderName, savePathId: item.savePathId, savePathName: item.savePathName, subscription: item.toJSON(), addedFiles: fresh };
      try {
        if (item.actionId) {
          actionTriggered = true;
          try {
            await this.actions.execute(item.actionId, userId, "subscription_new", context);
            actionStatus = "success";
          } catch (error) {
            actionStatus = "failed";
            actionError = error instanceof Error ? error.message : "自定义动作执行失败";
            throw error;
          }
        }
        if (item.taosyncJobId) await this.triggerTaoSync(userId, item.taosyncJobId);
      } catch (error) {
        const message = `已转存 ${fresh.length} 项，但后续联动失败：${error instanceof Error ? error.message : "未知错误"}`;
        await item.update({ status: "hook_failed", lastError: message });
        await this.recordRunLog({ item, userId, trigger, status: "hook_failed", files: fresh.map((file) => file.fileName), addedCount: fresh.length, actionTriggered, actionName, actionStatus, actionError, error: message });
        return { added: fresh.length, files: fresh, warning: message, result };
      }
      await this.recordRunLog({ item, userId, trigger, status: "success", files: fresh.map((file) => file.fileName), addedCount: fresh.length, actionTriggered, actionName, actionStatus, actionError, error: "" });
      return { added: fresh.length, files: fresh, result };
    } catch (error) {
      const rejected = error instanceof QuarkSaveRejectedError;
      const detail = rejected ? `${error.message}；订阅已暂停，系统不会自动重试转存或动作` : saveAttempted ? "转存请求已尝试，但结果未能完整确认；订阅已暂停，请核对目标网盘后再手动恢复，系统不会自动重试转存或动作" : classifySourceFailure(error).message;
      const message = transferred ? "夸克转存已确认，但本地进度未能保存；订阅已暂停，请人工核对后恢复，系统不会重复转存或动作" : detail;
      await item.update({ status: saveAttempted && !rejected ? "submission_unknown" : "failed", ...(saveAttempted ? { enabled: false } : {}), lastError: message, lastRunAt: new Date(), nextRunAt: this.nextRun(item, new Date()) });
      await this.recordRunLog({ item, userId, trigger, status: "failed", files: transferred ? fresh.map((file) => file.fileName) : [], addedCount: transferred ? fresh.length : 0, actionTriggered, actionName, actionStatus, actionError, error: message });
      throw new Error(message);
    }
  }

  private async recordRunLog(input: {
    item: QuarkSubscription; userId: string; trigger: SubscriptionRunTrigger; status: "success" | "no_change" | "failed" | "hook_failed";
    files: string[]; addedCount?: number; actionTriggered: boolean; actionName: string | null; actionStatus: "not_configured" | "not_triggered" | "success" | "failed"; actionError: string; error: string;
  }) {
    try {
      await QuarkSubscriptionLog.create({
        subscriptionId: input.item.id, userId: input.userId, subscriptionName: input.item.name, trigger: input.trigger, status: input.status,
        files: input.files, addedCount: input.addedCount ?? 0, actionTriggered: input.actionTriggered, actionName: input.actionName,
        actionStatus: input.actionStatus, actionError: input.actionError, error: input.error,
      });
    } catch (error) {
      logger.error("Failed to persist subscription run log", error);
    }
  }

  private async triggerTaoSync(userId: string, jobId: number) {
    const setting = await UserSetting.findOne({ where: { userId } });
    const cfg = (setting?.dataValues as any) || {};
    if (!cfg.taosyncUrl || !cfg.taosyncToken) throw new Error("未配置 TaoSync Webhook");
    const url = `${String(cfg.taosyncUrl).replace(/\/$/, "")}/svr/noAuth/webhook/sync`;
    try {
      await axios.post(url, { jobId }, { headers: { Authorization: `Bearer ${decryptSecret(cfg.taosyncToken)}`, "Content-Type": "application/json" }, timeout: 30000 });
    } catch { throw new Error("TaoSync Webhook 结果未确认，未自动重试；请先检查 TaoSync 作业，避免重复触发"); }
  }

  private async runDue() {
    if (this.ticking) return;
    this.ticking = true;
    try {
    const items = await QuarkSubscription.findAll({ where: { enabled: true } });
    for (const item of items) {
      if (this.running.has(item.id)) continue;
      await this.withLock(item.id, async () => {
        const current = await QuarkSubscription.findOne({ where: { id: item.id, userId: item.userId } });
        if (!current?.enabled) return;
        if (current.endDate && new Date(`${current.endDate}T23:59:59`).getTime() < Date.now()) { await current.update({ enabled: false, status: "expired" }); return; }
        const protection = normalizeSourceProtection(current.sourceProtection, current.shareUrl);
        const checkAt = current.sourceHealth?.nextCheckAt || nextSourceCheck(protection, current.nextRunAt, current.sourceHealth?.checkedAt);
        if (protection.mode !== "off" && checkAt && Date.parse(checkAt) <= Date.now()) await this.checkItemSources(current.userId, current).catch(() => undefined);
        await this.runSubscription(current.userId, current.id, "scheduled");
      }).catch(() => undefined);
    }
    } finally { this.ticking = false; }
  }

  private nextRun(item: QuarkSubscription, from: Date): Date {
    if (item.runAt && /^\d{1,2}:\d{2}$/.test(item.runAt)) {
      const [hour, minute] = item.runAt.split(":").map(Number);
      for (let offset = 0; offset <= 7; offset += 1) {
        const next = new Date(from);
        next.setDate(next.getDate() + offset);
        next.setSeconds(0, 0);
        next.setHours(hour, minute, 0, 0);
        if (next.getTime() > from.getTime() && this.isAllowedWeekday(item, next)) return next;
      }
      const fallback = new Date(from);
      fallback.setDate(fallback.getDate() + 1);
      fallback.setHours(hour, minute, 0, 0);
      return fallback;
    }
    const next = new Date(from.getTime() + Math.max(5, item.intervalMinutes || 60) * 60_000);
    for (let offset = 0; offset < 7 && !this.isAllowedWeekday(item, next); offset += 1) next.setDate(next.getDate() + 1);
    return next;
  }

  private isAllowedWeekday(item: QuarkSubscription, date: Date): boolean {
    if (!item.runWeek || item.runWeek.trim() === "*") return true;
    const days = item.runWeek.split(",").map((day) => Number(day.trim())).filter((day) => Number.isInteger(day) && day >= 0 && day <= 6);
    return days.includes(date.getDay());
  }
}
