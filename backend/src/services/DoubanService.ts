import { mediaRankingService } from "./MediaRankingService";

/** Compatibility wrapper for existing clients. No embedded account cookies. */
export class DoubanService {
  async getHotList(params: { type: string; tag: string; page_limit: string; page_start: string }) {
    return mediaRankingService.legacyDouban(params);
  }
}
