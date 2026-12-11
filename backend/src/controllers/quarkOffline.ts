import { Request, Response } from "express";
import { QuarkOfflineService, QuarkOfflineServiceError } from "../services/QuarkOfflineService";
import { QuarkOfflineError } from "../services/quark/QuarkOfflineAdapter";
import { OfflineJobError, QuarkOfflineJobService } from "../services/QuarkOfflineJobService";
import { quarkOfflineJobs, quarkOfflineService } from "../services/quarkOfflineRuntime";

/** CloudSaver owns this boundary; no third-party URLs or credentials reach callers. */
export class QuarkOfflineController {
  constructor(private readonly service: QuarkOfflineService = quarkOfflineService, private readonly jobs: QuarkOfflineJobService = quarkOfflineJobs) {}

  async createJob(req: Request, res: Response): Promise<void> {
    try { res.status(202).json({ data: await this.jobs.create(req.user?.userId, req.body) }); }
    catch (error) { this.writeError(res, error); }
  }
  async listJobs(req: Request, res: Response): Promise<void> {
    try { res.json({ data: await this.jobs.list(req.user?.userId) }); }
    catch (error) { this.writeError(res, error); }
  }
  async getJob(req: Request, res: Response): Promise<void> {
    try { res.json({ data: await this.jobs.get(req.user?.userId, req.params.id) }); }
    catch (error) { this.writeError(res, error); }
  }

  async capabilities(req: Request, res: Response): Promise<void> {
    try {
      res.json({ data: await this.service.getCapabilities(req.user?.userId) });
    } catch (error) {
      this.writeError(res, error);
    }
  }

  async parse(req: Request, res: Response): Promise<void> {
    try {
      res.json({ data: await this.service.parseForUser(req.user?.userId, req.body?.magnet) });
    } catch (error) {
      this.writeError(res, error);
    }
  }

  private writeError(res: Response, error: unknown): void {
    if (error instanceof OfflineJobError) {
      const errors = {
        AUTH_REQUIRED: [401, "请先登录 CloudSaver"], INVALID_JOB_REQUEST: [400, "请选择有效的资源文件和夸克目标目录"],
        ACTION_UNAVAILABLE: [409, "所选动作不存在、已停用或未设置为转存成功后触发"],
        JOB_UNAVAILABLE: [404, "转存任务不存在"], IDEMPOTENCY_CONFLICT: [409, "本次提交内容已改变，请重新发起转存"],
        TOO_MANY_JOBS: [429, "进行中的磁力转存任务过多，请等待部分任务完成"],
      } as const;
      const [status, message] = errors[error.code];
      res.status(status).json({ code: error.code, message });
      return;
    }
    // Never forward provider/database/decryption messages, stacks, or request config.
    if (error instanceof QuarkOfflineError) {
      if (error.code === "INVALID_MAGNET") {
        res.status(400).json({ code: error.code, message: "请输入包含唯一 BTIH 信息哈希的有效磁力链接" });
        return;
      }
      if (error.code === "ACCOUNT_REQUIRED") {
        res.status(409).json({ code: error.code, message: "请先配置有效的夸克账号 Cookie" });
        return;
      }
      if (error.code === "CAPABILITY_UNVERIFIED") {
        res.status(501).json({ code: error.code, message: "夸克离线保存与任务状态协议尚未验证，暂未开放此操作" });
        return;
      }
      if (error.code === "PARSING_NOT_FINISHED") {
        res.status(202).json({ code: error.code, message: "夸克正在解析资源，请稍后重试", retryAfterSeconds: 2 });
        return;
      }
      if (error.code === "UPSTREAM_REJECTED") {
        res.status(502).json({ code: error.code, message: "夸克暂时无法解析此磁力资源，请检查账号或稍后重试" });
        return;
      }
      if (error.code === "INVALID_UPSTREAM_RESPONSE") {
        res.status(502).json({ code: error.code, message: "夸克返回的资源信息不完整，暂时无法预览" });
        return;
      }
      if (error.code === "UPSTREAM_UNAVAILABLE") {
        res.status(502).json({ code: error.code, message: "暂时无法连接夸克解析服务，请稍后重试" });
        return;
      }
    }
    if (error instanceof QuarkOfflineServiceError && error.code === "AUTH_REQUIRED") {
      res.status(401).json({ code: error.code, message: "请先登录 CloudSaver" });
      return;
    }
    if (error instanceof QuarkOfflineServiceError && error.code === "ACCOUNT_UNAVAILABLE") {
      res.status(409).json({ code: error.code, message: "夸克账号凭据无法读取，请检查配置" });
      return;
    }
    if (error instanceof QuarkOfflineServiceError && error.code === "PREVIEW_UNAVAILABLE") {
      res.status(404).json({ code: error.code, message: "预览不存在或已过期，请重新解析资源" });
      return;
    }
    res.status(500).json({ code: "OFFLINE_SERVICE_ERROR", message: "夸克离线功能暂时不可用，请稍后重试" });
  }
}
