import { Request, Response } from "express";
import { inject, injectable } from "inversify";
import { TYPES } from "../core/types";
import { PansouService } from "../services/PansouService";
import { BaseController } from "./BaseController";

@injectable()
export class PansouController extends BaseController {
  constructor(@inject(TYPES.PansouService) private readonly pansouService: PansouService) {
    super();
  }

  async search(req: Request, res: Response): Promise<void> {
    await this.handleRequest(req, res, async () => ({
      data: await this.pansouService.search({
        keyword: String(req.body?.kw || req.query.kw || req.query.keyword || ""),
        channels: this.array(req.body?.channels || req.query.channels),
        conc: req.body?.conc ?? (req.query.conc !== undefined ? Number(req.query.conc) : undefined),
        cloudTypes: this.array(req.body?.cloud_types || req.query.cloud_types),
        refresh: req.body?.refresh ?? (req.query.refresh !== undefined ? req.query.refresh === "true" : undefined),
        res: (req.body?.res || req.query.res) as "all" | "results" | "merge" | undefined,
        src: req.body?.src || req.query.src,
        plugins: this.array(req.body?.plugins || req.query.plugins),
        ext: req.body?.ext,
        filter: req.body?.filter,
      }),
    }));
  }

  async checkLinks(req: Request, res: Response): Promise<void> {
    await this.handleRequest(req, res, async () => ({
      data: await this.pansouService.checkLinks(req.body?.items, {
        proxy: req.body?.proxy_url || req.body?.proxy,
        viewToken: req.body?.view_token,
      }),
    }));
  }

  async health(req: Request, res: Response): Promise<void> {
    await this.handleRequest(req, res, async () => ({ data: await this.pansouService.health() }));
  }

  private array(value: unknown): string[] | undefined {
    if (Array.isArray(value)) return value.map(String).filter(Boolean);
    if (typeof value === "string" && value.trim()) return value.split(",").map((v) => v.trim());
    return undefined;
  }
}

