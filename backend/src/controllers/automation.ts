import { Request, Response } from "express";
import { injectable, inject } from "inversify";
import { TYPES } from "../core/types";
import { ActionService } from "../services/ActionService";
import { SubscriptionService } from "../services/SubscriptionService";

function getUserId(req: Request): string { const id = req.user?.userId; if (!id) throw new Error("用户ID无效"); return id; }
function send(res: Response, action: () => Promise<unknown>) { action().then((data) => res.json({ success: true, code: 0, data })).catch((error) => res.status(200).json({ success: false, code: 10000, data: null, message: error instanceof Error ? error.message : "操作失败" })); }

@injectable()
export class AutomationController {
  constructor(@inject(TYPES.ActionService) private actions: ActionService, @inject(TYPES.SubscriptionService) private subscriptions: SubscriptionService) {}
  listActions(req: Request, res: Response) { send(res, () => this.actions.list(getUserId(req))); }
  saveAction(req: Request, res: Response) { send(res, () => this.actions.save(getUserId(req), req.body)); }
  deleteAction(req: Request, res: Response) { send(res, () => this.actions.remove(getUserId(req), Number(req.params.id))); }
  actionLogs(req: Request, res: Response) { send(res, () => this.actions.logs(getUserId(req), Number(req.params.id))); }
  executeAction(req: Request, res: Response) {
    const trigger = req.body?.trigger === "save_success" ? "save_success" : "manual";
    return send(res, () => this.actions.execute(Number(req.params.id), getUserId(req), trigger, req.body?.context || {}));
  }
  listSubscriptions(req: Request, res: Response) { send(res, () => this.subscriptions.list(getUserId(req))); }
  subscriptionLogs(req: Request, res: Response) { send(res, () => this.subscriptions.logs(getUserId(req), Number(req.params.id))); }
  saveSubscription(req: Request, res: Response) { send(res, () => this.subscriptions.save(getUserId(req), req.body)); }
  previewSubscription(req: Request, res: Response) { send(res, () => this.subscriptions.preview(getUserId(req), req.body)); }
  deleteSubscription(req: Request, res: Response) { send(res, () => this.subscriptions.remove(getUserId(req), Number(req.params.id))); }
  runSubscription(req: Request, res: Response) { send(res, () => this.subscriptions.runNow(getUserId(req), Number(req.params.id))); }
  checkSubscriptionSources(req: Request, res: Response) { send(res, () => this.subscriptions.checkSources(getUserId(req), Number(req.params.id))); }
  searchSubscriptionSources(req: Request, res: Response) { send(res, () => this.subscriptions.searchSources(getUserId(req), Number(req.params.id), req.body)); }
}
