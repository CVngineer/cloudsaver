import { Request, Response } from "express";
import { injectable, inject } from "inversify";
import { TYPES } from "../core/types";
import { QuarkService } from "../services/QuarkService";
import { BaseCloudController } from "./BaseCloudController";

@injectable()
export class QuarkController extends BaseCloudController {
  constructor(@inject(TYPES.QuarkService) quarkService: QuarkService) {
    super(quarkService);
    this.quarkService = quarkService;
  }

  private quarkService: QuarkService;

  async getShareChildren(req: Request, res: Response): Promise<void> {
    await this.handleRequest(req, res, async () => {
      await this.quarkService.setCookie(req);
      const pwdId = String(req.query.pwdId || "");
      const stoken = String(req.query.stoken || "");
      const parentFid = String(req.query.parentFid || "");
      if (!pwdId || !stoken || !parentFid) throw new Error("分享目录参数不完整");
      return await this.quarkService.getShareChildren(pwdId, stoken, parentFid);
    });
  }
}
