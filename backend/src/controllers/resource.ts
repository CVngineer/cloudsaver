import { Request, Response } from "express";
import { injectable, inject } from "inversify";
import { TYPES } from "../core/types";
import { Searcher } from "../services/Searcher";
import { PansouService } from "../services/PansouService";
import GlobalSetting from "../models/GlobalSetting";
import { BaseController } from "./BaseController";

@injectable()
export class ResourceController extends BaseController {
  constructor(@inject(TYPES.Searcher) private searcher: Searcher, @inject(TYPES.PansouService) private pansou: PansouService) {
    super();
  }

  async search(req: Request, res: Response): Promise<void> {
    await this.handleRequest(req, res, async () => {
      const { keyword, channelId = "", lastMessageId = "" } = req.query;
      const global = await GlobalSetting.findOne();
      if (global?.isPansouEnabled && global.pansouBaseUrl && String(keyword || "").trim() && !channelId && !lastMessageId) {
        const result = await this.pansou.search({ keyword: String(keyword || "") });
        const fields = Array.isArray(global.pansouDisplayFields) ? global.pansouDisplayFields : [];
        const mergeLinks = Object.entries(result.merged_by_type || {}).flatMap(([type, items]) =>
          (items as any[]).map((item) => ({ ...item, type: item.type || type }))
        );
        const rawResults = (result.results || []).flatMap((entry: any) =>
          Array.isArray(entry.links)
            ? entry.links.map((link: any) => ({ ...entry, ...link, datetime: entry.datetime, link_datetime: link.datetime, type: link.type || link.disk_type || "others" }))
            : []
        );
        const entries = result.res === "results" ? rawResults : result.res === "all" ? [...rawResults, ...mergeLinks] : mergeLinks.length ? mergeLinks : rawResults;
        const seen = new Set<string>();
        const escape = (value: string) => value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]!));
        const list = entries.flatMap((item: any) => {
          const url = String(item.url || "").trim();
          if (!/^(?:https?:\/\/|magnet:\?|ed2k:\/\/)/i.test(url) || seen.has(url)) return [];
          seen.add(url);
          const note = String(item.note || item.content || "");
          const source = String(item.source || item.channel || "");
          const workTitle = String(item.work_title || item.title || "");
          return [{
            id: `${item.type || item.disk_type || "others"}:${url}`,
            title: fields.includes("work_title") ? workTitle || note || url : note || url,
            completeTitle: fields.includes("work_title") ? workTitle || note || url : note || url,
            channel: source || "Pansou",
            channelId: "pansou",
            cloudLinks: [url],
            cloudType: item.type || item.disk_type || "others",
            password: item.password || "",
            pubDate: item.datetime || "",
            content: fields.includes("note") ? escape(note) : "",
            tags: fields.includes("tags") && Array.isArray(item.tags) ? item.tags : [],
            image: item.image || item.thumbnail || undefined,
            source: source || "pansou",
            pansouFields: fields,
            pansouMeta: {
              source,
              datetime: item.datetime || "",
              password: item.password || "",
              linkDatetime: item.link_datetime || "",
              workTitle,
              messageId: item.message_id || "",
              uniqueId: item.unique_id || "",
              channel: item.channel || "",
            },
          }];
        });
        return { data: [{ id: "pansou", list, displayList: true, channelInfo: { channelId: "pansou", name: "Pansou", channelLogo: "" } }] };
      }
      return await this.searcher.searchAll(
        keyword as string,
        channelId as string,
        lastMessageId as string
      );
    });
  }
}
