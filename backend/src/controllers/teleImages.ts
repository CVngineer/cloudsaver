import { Request, Response } from "express";
import { injectable, inject } from "inversify";
import { TYPES } from "../core/types";
import { ImageService } from "../services/ImageService";
import { BaseController } from "./BaseController";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

@injectable()
export class ImageController extends BaseController {
  constructor(@inject(TYPES.ImageService) private imageService: ImageService) {
    super();
  }

  async getImages(req: Request, res: Response): Promise<void> {
    await this.handleRequest(req, res, async () => {
      const url = (req.query.url as string) || "";
      const response = await this.imageService.getImages(url);

      // 设置正确的响应头
      const contentType = String(response.headers["content-type"] || "");
      if (!contentType.toLowerCase().startsWith("image/")) {
        response.data.destroy();
        res.status(415).json({ message: "目标地址未返回图片" });
        return;
      }
      res.setHeader("Content-Type", contentType);
      res.setHeader("Cache-Control", "public, max-age=21600, stale-while-revalidate=86400");

      // 确保清除任何可能导致304响应的头信息
      res.removeHeader("etag");
      res.removeHeader("last-modified");

      let received = 0;
      const sizeLimit = new Transform({ transform(chunk, _encoding, callback) {
        received += chunk.length;
        callback(received > 12 * 1024 * 1024 ? new Error("图片文件过大") : null, chunk);
      } });
      try {
        await pipeline(response.data, sizeLimit, res);
      } catch {
        // The image element will use its fallback; never write JSON into a partial image response.
        if (!res.destroyed) res.destroy();
      }
    });
  }

  async getPoster(req: Request, res: Response): Promise<void> {
    await this.handleRequest(req, res, async () => {
      const title = String(req.query.title || "");
      const year = req.query.year ? String(req.query.year) : undefined;
      return { data: { url: await this.imageService.searchPoster(title, year) } };
    });
  }
}
