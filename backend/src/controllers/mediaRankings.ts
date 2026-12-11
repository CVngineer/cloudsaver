import { Request, Response } from "express";
import { ApiResponse } from "../core/ApiResponse";
import { mediaRankingService, MediaRankingService, RankingInputError } from "../services/MediaRankingService";

export class MediaRankingController {
  constructor(private readonly service: MediaRankingService = mediaRankingService) {}
  async catalog(_req: Request, res: Response): Promise<void> {
    try { res.json(ApiResponse.success(await this.service.catalog())); }
    catch { res.status(503).json(ApiResponse.error("榜单目录暂不可用，请稍后重试")); }
  }
  async list(req: Request, res: Response): Promise<void> {
    try {
      if (req.query.refresh !== undefined && req.query.refresh !== "1") throw new RankingInputError();
      res.json(ApiResponse.success(await this.service.list(req.query.boardId, req.query.page ?? "1", req.query.pageSize, req.query.refresh === "1")));
    }
    catch (error) { res.status(error instanceof RankingInputError ? 400 : 503).json(ApiResponse.error(error instanceof RankingInputError ? error.message : "榜单服务暂不可用，请稍后重试")); }
  }
}
