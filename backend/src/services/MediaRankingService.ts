import axios from "axios";
import { Buffer } from "node:buffer";
import tunnel from "tunnel";
import GlobalSetting from "../models/GlobalSetting";
import { decryptSecret } from "../utils/secret";

export type RankingSourceId = "douban" | "rottentomatoes" | "tmdb";
export interface RankingSource { id: RankingSourceId; name: string; homepage: string; }
export interface RankingBoard { id: string; sourceId: RankingSourceId; name: string; description: string; mediaType: "movie" | "tv" | "mixed"; pageSize: number; maxPage: number; sourceUrl: string; available: boolean; }
export interface RankingItem { id: string; title: string; originalTitle?: string; cover: string; url: string; mediaType: "movie" | "tv"; year?: string; score?: number; scoreScale?: 10 | 100; scoreLabel?: string; audienceScore?: number; isNew?: boolean; }
export interface RankingError { code: string; message: string; }
export interface RankingList { source: RankingSource; board: RankingBoard; items: RankingItem[]; pagination: { page: number; pageSize: number; hasNext: boolean; total?: number; totalPages?: number; maxPage: number }; cache: { hit: boolean; stale: boolean; fetchedAt: string; expiresAt: string }; error?: RankingError; }
type Definition = Omit<RankingBoard, "available"> & { path?: string; tag?: string; sort?: string };
type RankingSlot = RankingItem | null;
type NativeRankingList = RankingList & { slots: RankingSlot[] };
type Entry = { value: NativeRankingList; fetched: number };
const SOURCES: RankingSource[] = [{ id: "douban", name: "豆瓣", homepage: "https://movie.douban.com/" }, { id: "rottentomatoes", name: "烂番茄 Rotten Tomatoes", homepage: "https://www.rottentomatoes.com/" }, { id: "tmdb", name: "TMDB", homepage: "https://www.themoviedb.org/" }];
const DOUBAN: [string, string, "movie" | "tv", string, string?][] = [
  ["movie-hot", "热门电影", "movie", "热门"], ["movie-latest", "最新电影", "movie", "最新", "time"], ["movie-top", "豆瓣高分电影", "movie", "豆瓣高分", "rank"],
  ["movie-chinese", "华语电影", "movie", "华语"], ["movie-foreign", "欧美电影", "movie", "欧美"], ["movie-action", "动作电影", "movie", "动作"], ["movie-comedy", "喜剧电影", "movie", "喜剧"], ["movie-romance", "爱情电影", "movie", "爱情"], ["movie-scifi", "科幻电影", "movie", "科幻"], ["movie-animation", "动画电影", "movie", "动画"], ["movie-suspense", "悬疑电影", "movie", "悬疑"], ["movie-horror", "恐怖电影", "movie", "恐怖"], ["movie-documentary", "纪录电影", "movie", "纪录片"],
  ["tv-hot", "热门剧集", "tv", "热门"], ["tv-chinese", "国产剧", "tv", "国产剧"], ["tv-american", "美剧", "tv", "美剧"], ["tv-british", "英剧", "tv", "英剧"], ["tv-korean", "韩剧", "tv", "韩剧"], ["tv-japanese", "日剧", "tv", "日剧"], ["tv-animation", "日本动画", "tv", "日本动画"], ["tv-variety", "综艺", "tv", "综艺"], ["tv-documentary", "纪录剧集", "tv", "纪录片"]
];
const RT: [string, string, "movie" | "tv", string][] = [["movies-in-theaters", "正在上映电影", "movie", "movies_in_theaters"], ["movies-at-home", "居家热播电影", "movie", "movies_at_home"], ["movies-coming-soon", "即将上映电影", "movie", "movies_coming_soon"], ["tv-popular", "热门剧集", "tv", "tv_series_browse"]];
const TMDB: [string, string, "movie" | "tv" | "mixed", string][] = [["movie-popular", "热门电影", "movie", "movie/popular"], ["movie-top-rated", "高分电影", "movie", "movie/top_rated"], ["movie-now-playing", "正在上映电影", "movie", "movie/now_playing"], ["movie-upcoming", "即将上映电影", "movie", "movie/upcoming"], ["tv-popular", "热门剧集", "tv", "tv/popular"], ["tv-top-rated", "高分剧集", "tv", "tv/top_rated"], ["tv-on-the-air", "正在播出剧集", "tv", "tv/on_the_air"], ["tv-airing-today", "今日播出剧集", "tv", "tv/airing_today"], ["trending-week", "本周影视趋势", "mixed", "trending/all/week"]];
const BOARDS: Definition[] = [
  ...DOUBAN.map(([id, name, mediaType, tag, sort]) => ({ id: "douban-" + id, sourceId: "douban" as const, name, description: `豆瓣公开${name}分类，按${sort === "rank" ? "评分" : sort === "time" ? "最新" : "推荐"}排序；不是官方 Top250 名次榜。`, mediaType, pageSize: 20, maxPage: 25, tag, sort: sort || "recommend", sourceUrl: `https://movie.douban.com/${mediaType === "tv" ? "tv" : "explore"}#!type=${mediaType}&tag=${encodeURIComponent(tag)}` })),
  ...RT.map(([id, name, mediaType, path]) => ({ id: "rt-" + id, sourceId: "rottentomatoes" as const, name, description: "烂番茄公开 Browse 按热度排列；Tomatometer 为影评人好评率，观众好评率独立显示，均非十分制评分。", mediaType, pageSize: 30, maxPage: 10, path: path + "/sort%3Apopular", sourceUrl: `https://www.rottentomatoes.com/browse/${path}/sort:popular` })),
  ...TMDB.map(([id, name, mediaType, path]) => ({ id: "tmdb-" + id, sourceId: "tmdb" as const, name, description: "TMDB 官方 API 实时榜单；评分为 TMDB 用户评分，不代表豆瓣或烂番茄。需配置 TMDB API Key 或 Read Access Token。", mediaType, pageSize: 20, maxPage: 50, path, sourceUrl: "https://www.themoviedb.org/" + (path.endsWith("/popular") ? path.split("/")[0] : path.replace(/_/g, "-")) }))
];
const TTL = 10 * 60_000, STALE_TTL = 60 * 60_000, MAX_CACHE = 256;
export class RankingInputError extends Error { constructor() { super("请选择有效榜单和分页；榜单来源与请求地址不可自定义"); this.name = "RankingInputError"; } }
class UpstreamRankingError extends Error { constructor(readonly code: string, message: string) { super(message); } }
const textValue = (value: unknown, max = 300): string => typeof value === "string" ? value.replace(/[\x00-\x1f\x7f<>]/g, "").trim().slice(0, max) : "";
const obj = (value: unknown): Record<string, any> | undefined => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : undefined;
const score = (value: unknown, max: number): number | undefined => { if (value === null || value === undefined || value === "" || (typeof value !== "string" && typeof value !== "number")) return undefined; const n = Number(value); return Number.isFinite(n) && n >= 0 && (n > 0 || max === 100) && n <= max ? n : undefined; };
function externalUrl(value: unknown, source: RankingSourceId, image = false): string {
  if (typeof value !== "string" || value.length > 3000) return "";
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port) return "";
    if (image) {
      if (source === "douban" && /^img[0-9]+\.doubanio\.com$/.test(url.hostname) && url.pathname.startsWith("/view/photo/")) return url.href;
      if (source === "rottentomatoes" && url.hostname === "resizing.flixster.com") return url.href;
      if (source === "tmdb" && url.hostname === "image.tmdb.org" && /^\/t\/p\/w342\/[A-Za-z0-9_.-]+$/.test(url.pathname)) return url.href;
    } else {
      if (source === "douban" && url.hostname === "movie.douban.com" && /^\/subject\/[0-9]+\/?$/.test(url.pathname)) return url.href;
      if (source === "rottentomatoes" && url.hostname === "www.rottentomatoes.com" && /^\/(m|tv)\/[A-Za-z0-9_-]+(?:\/s[0-9]+)?\/?$/.test(url.pathname)) return url.href;
      if (source === "tmdb" && url.hostname === "www.themoviedb.org" && /^\/(movie|tv)\/[0-9]+$/.test(url.pathname)) return url.href;
    }
  } catch { /* Drop unsafe external links rather than forwarding provider content. */ }
  return "";
}
function unique(items: RankingItem[]): RankingItem[] { const seen = new Set<string>(); return items.filter(item => { if (seen.has(item.id)) return false; seen.add(item.id); return true; }); }
function publicItems(slots: RankingSlot[]): RankingItem[] { return unique(slots.filter((item): item is RankingItem => item !== null)); }
function publicList(value: NativeRankingList): RankingList { const { slots, ...result } = value; return result; }
function parseDouban(body: unknown, mediaType: "movie" | "tv"): RankingSlot[] {
  const rows = obj(body)?.subjects;
  if (!Array.isArray(rows)) throw new UpstreamRankingError("SOURCE_FORMAT_CHANGED", "豆瓣返回了验证页面或不支持的数据格式，请稍后再试或打开来源网站");
  return rows.slice(0, 100).map(value => {
    const row = obj(value); if (!row) return null;
    const id = String(row.id || ""), title = textValue(row.title), url = externalUrl(row.url, "douban");
    if (!/^[0-9]+$/.test(id) || !title || !url) return null;
    const rating = score(row.rate, 10);
    return { id: "douban:" + id, title, url, cover: externalUrl(row.cover, "douban", true), mediaType, ...(rating === undefined ? {} : { score: rating, scoreScale: 10 as const, scoreLabel: "豆瓣评分" }), isNew: row.is_new === true };
  });
}
/** The official Browse page uses this same public JSON grid and opaque cursor. */
function parseRottenTomatoes(body: unknown, mediaType: "movie" | "tv", page: number): { slots: RankingSlot[]; hasNext: boolean } {
  const data = obj(body), grid = obj(data?.grid), pageInfo = obj(data?.pageInfo);
  if (!grid || !Array.isArray(grid.list) || grid.list.length > 30 || !pageInfo || typeof pageInfo.hasNextPage !== "boolean") throw new UpstreamRankingError("SOURCE_FORMAT_CHANGED", "烂番茄返回了验证页面或新格式，请稍后重试或打开来源网站");
  const offset = (page - 1) * 30;
  if (grid.list.length && (pageInfo.startCursor !== Buffer.from(String(offset), "utf8").toString("base64") || pageInfo.endCursor !== Buffer.from(String(offset + grid.list.length - 1), "utf8").toString("base64"))) throw new UpstreamRankingError("SOURCE_PAGINATION_CHANGED", "烂番茄分页格式已变化，请打开来源网站查看后续内容");
  const slots = grid.list.map((value: unknown) => {
    const row = obj(value); if (!row) return null;
    const title = textValue(row.title), path = typeof row.mediaUrl === "string" ? row.mediaUrl : "";
    const url = externalUrl("https://www.rottentomatoes.com" + path, "rottentomatoes");
    if (!title || !url) return null;
    const critic = score(obj(row.criticsScore)?.score, 100), audience = score(obj(row.audienceScore)?.score, 100);
    return { id: "rottentomatoes:" + path, title, url, cover: externalUrl(row.posterUri, "rottentomatoes", true), mediaType, ...(critic === undefined ? {} : { score: critic, scoreScale: 100 as const, scoreLabel: "Tomatometer 影评人好评率" }), ...(audience === undefined ? {} : { audienceScore: audience }) };
  });
  return { slots, hasNext: pageInfo.hasNextPage };
}
function parseTmdb(body: unknown, board: Definition): { slots: RankingSlot[]; total?: number; totalPages: number } {
  const data = obj(body);
  if (!data || !Array.isArray(data.results) || !Number.isInteger(data.total_pages) || data.total_pages < 0) throw new UpstreamRankingError("SOURCE_FORMAT_CHANGED", "TMDB 返回格式暂不可读取，请稍后再试");
  const slots = data.results.slice(0, 20).map((value: unknown) => {
    const row = obj(value); if (!row || !Number.isSafeInteger(row.id) || row.id < 1 || row.adult === true) return null;
    const mediaType = board.mediaType === "mixed" ? row.media_type : board.mediaType;
    if (mediaType !== "movie" && mediaType !== "tv") return null;
    const title = textValue(mediaType === "movie" ? row.title : row.name), originalTitle = textValue(mediaType === "movie" ? row.original_title : row.original_name);
    if (!title) return null;
    const path = typeof row.poster_path === "string" && /^\/[A-Za-z0-9_.-]+$/.test(row.poster_path) ? row.poster_path : "";
    const date = textValue(mediaType === "movie" ? row.release_date : row.first_air_date), rating = score(row.vote_average, 10);
    return { id: `tmdb:${mediaType}:${row.id}`, title, ...(originalTitle ? { originalTitle } : {}), cover: path ? externalUrl("https://image.tmdb.org/t/p/w342" + path, "tmdb", true) : "", url: externalUrl(`https://www.themoviedb.org/${mediaType}/${row.id}`, "tmdb"), mediaType: mediaType as "movie" | "tv", ...(/^\d{4}-/.test(date) ? { year: date.slice(0, 4) } : {}), ...(rating === undefined ? {} : { score: rating, scoreScale: 10 as const, scoreLabel: "TMDB 用户评分" }) };
  });
  return { slots, total: Number.isSafeInteger(data.total_results) && data.total_results >= 0 ? data.total_results : undefined, totalPages: Math.min(board.maxPage, data.total_pages) };
}
export class MediaRankingService {
  private cache = new Map<string, Entry>();
  private pending = new Map<string, Promise<NativeRankingList>>();
  private failures = new Map<string, { at: number; error: RankingError }>();
  private sourceErrors = new Map<RankingSourceId, RankingError>();
  private async tmdbKey(): Promise<string> { try { const setting = await GlobalSetting.findOne({ attributes: ["tmdbApiKey"] }); return decryptSecret(String(setting?.getDataValue("tmdbApiKey") || "")).trim(); } catch { return ""; } }
  private publicBoard(board: Definition, available = true): RankingBoard { const { path, tag, sort, ...value } = board; return { ...value, available }; }
  async catalog() {
    const tmdbConfigured = !!(await this.tmdbKey());
    return { sources: SOURCES.map(source => {
      const configured = source.id !== "tmdb" || tmdbConfigured, error = this.sourceErrors.get(source.id);
      return { ...source, available: configured, status: !configured ? "requires_configuration" : error ? "temporarily_unavailable" : "available", message: !configured ? "请在设置中配置 TMDB API Key 或 Read Access Token 后使用" : error?.message || "使用该平台真实公开数据；可用性以本次加载结果为准", boards: BOARDS.filter(board => board.sourceId === source.id).map(board => this.publicBoard(board, configured)) };
    }) };
  }
  private safeFailure(error: unknown, source?: RankingSourceId): RankingError {
    if (error instanceof UpstreamRankingError) return { code: error.code, message: error.message };
    const status = obj(obj(error)?.response)?.status;
    if (status === 401) return { code: "SOURCE_AUTH_FAILED", message: "来源拒绝认证，请检查 TMDB API 配置后重试" };
    if (status === 403 || status === 429) return { code: "SOURCE_RATE_LIMITED", message: "来源暂时限制访问或要求验证，请稍后重试或打开来源网站" };
    if (source === "rottentomatoes") {
      const code = String(obj(error)?.code || obj(obj(error)?.cause)?.code || "");
      const guidance = "可先重试；国内网络持续失败时，可在设置中启用可用的 HTTP 代理。Docker Desktop 连接宿主机代理请使用 host.docker.internal，而非 127.0.0.1";
      if (["ENOTFOUND", "EAI_AGAIN"].includes(code)) return { code: "SOURCE_DNS_FAILED", message: "烂番茄域名解析失败。" + guidance };
      if (["ECONNABORTED", "ETIMEDOUT", "ERR_CANCELED"].includes(code)) return { code: "SOURCE_TIMEOUT", message: "烂番茄连接超时，已自动重试。" + guidance };
      return { code: "SOURCE_UNAVAILABLE", message: "烂番茄网络连接暂时失败。" + guidance };
    }
    return { code: "SOURCE_UNAVAILABLE", message: "榜单来源暂时无法访问，请稍后重试或打开来源网站" };
  }
  private async get(url: string, params: Record<string, string | number>, key = ""): Promise<unknown> {
    const headers = { Accept: "application/json,text/html", "User-Agent": "Mozilla/5.0 CloudSaver MediaRankings", ...(url.startsWith("https://movie.douban.com/") ? { Referer: "https://movie.douban.com/" } : {}), ...(key.includes(".") ? { Authorization: "Bearer " + key } : {}) };
    const isRt = url.startsWith("https://www.rottentomatoes.com/");
    let httpsAgent;
    if (isRt || url.startsWith("https://api.themoviedb.org/")) {
      const settings = await GlobalSetting.findOne({ attributes: ["isProxyEnabled", "httpProxyHost", "httpProxyPort"] });
      if (settings?.getDataValue("isProxyEnabled") === true) {
        const host = String(settings.getDataValue("httpProxyHost") || "").trim(), port = Number(settings.getDataValue("httpProxyPort"));
        if (!host || !/^[A-Za-z0-9_.:-]+$/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) throw new UpstreamRankingError("SOURCE_PROXY_INVALID", "已启用的 HTTP 代理配置无效，请在设置中检查代理服务器与端口");
        httpsAgent = tunnel.httpsOverHttp({ proxy: { host, port } });
      }
    }
    const signal = AbortSignal.timeout(isRt ? 13_000 : 10_000);
    for (let attempt = 0; attempt < (isRt ? 2 : 1); attempt++) {
      try {
        const response = await axios.get(url, { params: { ...params, ...(key && !key.includes(".") ? { api_key: key } : {}) }, headers, proxy: false, httpsAgent, ...(attempt && !httpsAgent ? { family: 4 } : {}), timeout: isRt ? 6000 : 9000, signal, maxRedirects: 0, maxContentLength: 2_000_000, maxBodyLength: 0 });
        return response.data;
      } catch (error) {
        const status = Number(obj(obj(error)?.response)?.status || 0), code = String(obj(error)?.code || "");
        if (!isRt || attempt || signal.aborted || (status && status < 500) || (!status && !["ECONNRESET", "ECONNABORTED", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND", "ECONNREFUSED", "EPIPE"].includes(code))) throw error;
      }
    }
    throw new Error("Ranking request failed");
  }
  async list(boardId: unknown, pageInput: unknown = "1", pageSizeInput?: unknown, refresh = false): Promise<RankingList> {
    const board = typeof boardId === "string" ? BOARDS.find(entry => entry.id === boardId) : undefined;
    if (!board || (typeof pageInput !== "string" && typeof pageInput !== "number") || !/^[1-9][0-9]*$/.test(String(pageInput))) throw new RankingInputError();
    const pageSize = pageSizeInput === undefined ? board.pageSize : (typeof pageSizeInput === "string" || typeof pageSizeInput === "number") && /^[1-9][0-9]*$/.test(String(pageSizeInput)) ? Number(pageSizeInput) : NaN;
    if (![20, 30, 40, 60, 90, 100].includes(pageSize) || ([30, 90].includes(pageSize) && board.sourceId !== "rottentomatoes")) throw new RankingInputError();
    const page = Number(pageInput), maxPage = Math.ceil(board.maxPage * board.pageSize / pageSize);
    if (!Number.isSafeInteger(page) || page > maxPage) throw new RankingInputError();
    if (pageSize === board.pageSize) return publicList(await this.nativeList(board.id, page, refresh));
    const start = (page - 1) * pageSize, firstNativePage = Math.floor(start / board.pageSize) + 1, lastNativePage = Math.min(board.maxPage, Math.ceil((start + pageSize) / board.pageSize));
    const results = await Promise.all(Array.from({ length: lastNativePage - firstNativePage + 1 }, (_, offset) => this.nativeList(board.id, firstNativePage + offset, refresh)));
    const included: NativeRankingList[] = [];
    for (const result of results) { included.push(result); if (result.error && !result.items.length || !result.pagination.hasNext) break; }
    const failed = included.find(result => result.error && !result.items.length), first = included[0], last = included[included.length - 1];
    const fetchedAt = included.map(result => result.cache.fetchedAt).filter(Boolean).sort()[0] || "";
    const expiresAt = included.map(result => result.cache.expiresAt).filter(Boolean).sort()[0] || "";
    const combined = included.flatMap(result => result.slots), skip = start % board.pageSize;
    return { ...publicList(first), items: failed ? [] : publicItems(combined.slice(skip, skip + pageSize)), pagination: { ...last.pagination, page, pageSize, maxPage, hasNext: !failed && (combined.length > skip + pageSize || last.pagination.hasNext) && page < maxPage, ...(last.pagination.totalPages === undefined ? {} : { totalPages: Math.ceil(last.pagination.totalPages * board.pageSize / pageSize) }) }, cache: { hit: included.every(result => result.cache.hit), stale: !failed && included.some(result => result.cache.stale), fetchedAt: failed ? "" : fetchedAt, expiresAt: failed ? "" : expiresAt }, ...(included.some(result => result.error) ? { error: included.find(result => result.error)!.error } : {}) };
  }
  private async nativeList(boardId: unknown, pageInput: unknown = "1", refresh = false): Promise<NativeRankingList> {
    const board = typeof boardId === "string" ? BOARDS.find(entry => entry.id === boardId) : undefined;
    if (!board || (typeof pageInput !== "string" && typeof pageInput !== "number") || !/^[1-9][0-9]*$/.test(String(pageInput))) throw new RankingInputError();
    const page = Number(pageInput); if (!Number.isSafeInteger(page) || page > board.maxPage) throw new RankingInputError();
    const source = SOURCES.find(entry => entry.id === board.sourceId)!;
    const key = board.sourceId === "tmdb" ? await this.tmdbKey() : "";
    const empty = (error: RankingError): NativeRankingList => ({ source, board: this.publicBoard(board, error.code !== "SOURCE_REQUIRES_CONFIGURATION"), items: [], slots: [], pagination: { page, pageSize: board.pageSize, maxPage: board.maxPage, hasNext: false }, cache: { hit: false, stale: false, fetchedAt: "", expiresAt: "" }, error });
    if (board.sourceId === "tmdb" && !key) return empty({ code: "SOURCE_REQUIRES_CONFIGURATION", message: "请先在设置中配置 TMDB API Key 或 Read Access Token" });
    const cacheKey = board.id + ":" + page, cached = this.cache.get(cacheKey), now = Date.now();
    if (!refresh && cached && now - cached.fetched < TTL) return { ...cached.value, cache: { ...cached.value.cache, hit: true } };
    const failed = this.failures.get(cacheKey);
    const fallback = (error: RankingError): NativeRankingList => cached && now - cached.fetched < STALE_TTL ? { ...cached.value, cache: { ...cached.value.cache, hit: true, stale: true }, error } : empty(error);
    if (!refresh && failed && now - failed.at < 30_000) return fallback(failed.error);
    const inflight = this.pending.get(cacheKey); if (inflight) return inflight;
    if (this.pending.size >= 6) return fallback({ code: "SOURCE_BUSY", message: "榜单请求较多，请稍后重试" });
    const task = (async (): Promise<NativeRankingList> => {
      try {
        let slots: RankingSlot[], hasNext = false, total: number | undefined, totalPages: number | undefined;
        if (board.sourceId === "douban") { slots = parseDouban(await this.get("https://movie.douban.com/j/search_subjects", { type: board.mediaType, tag: board.tag!, sort: board.sort!, page_limit: board.pageSize, page_start: (page - 1) * board.pageSize }), board.mediaType as "movie" | "tv"); hasNext = slots.length === board.pageSize; }
        else if (board.sourceId === "rottentomatoes") { const params: Record<string, string | number> = page === 1 ? {} : { after: Buffer.from(String((page - 1) * board.pageSize - 1), "utf8").toString("base64") }; const result = parseRottenTomatoes(await this.get("https://www.rottentomatoes.com/cnapi/browse/" + board.path, params), board.mediaType as "movie" | "tv", page); slots = result.slots; hasNext = result.hasNext; }
        else { const result = parseTmdb(await this.get("https://api.themoviedb.org/3/" + board.path, { language: "zh-CN", page, include_adult: "false" }, key), board); slots = result.slots; total = result.total; totalPages = result.totalPages; hasNext = page < result.totalPages; }
        const fetched = Date.now(), value: NativeRankingList = { source, board: this.publicBoard(board), items: publicItems(slots), slots, pagination: { page, pageSize: board.pageSize, hasNext: hasNext && page < board.maxPage, maxPage: board.maxPage, ...(total === undefined ? {} : { total }), ...(totalPages === undefined ? {} : { totalPages }) }, cache: { hit: false, stale: false, fetchedAt: new Date(fetched).toISOString(), expiresAt: new Date(fetched + TTL).toISOString() } };
        this.cache.delete(cacheKey); this.cache.set(cacheKey, { value, fetched }); this.failures.delete(cacheKey); this.sourceErrors.delete(board.sourceId);
        if (this.cache.size > MAX_CACHE) this.cache.delete(this.cache.keys().next().value!);
        return value;
      } catch (error) { const failure = this.safeFailure(error, board.sourceId); this.failures.delete(cacheKey); this.failures.set(cacheKey, { at: Date.now(), error: failure }); if (this.failures.size > MAX_CACHE) this.failures.delete(this.failures.keys().next().value!); this.sourceErrors.set(board.sourceId, failure); return fallback(failure); }
      finally { this.pending.delete(cacheKey); }
    })();
    this.pending.set(cacheKey, task); return task;
  }
  async legacyDouban(params: { type: unknown; tag: unknown; page_limit: unknown; page_start: unknown }) {
    const { type, tag, page_limit, page_start } = params;
    if ((type !== "movie" && type !== "tv") || typeof tag !== "string" || !DOUBAN.some(entry => entry[2] === type && entry[3] === tag) || typeof page_limit !== "string" || typeof page_start !== "string" || !/^[1-9][0-9]?$/.test(page_limit) || Number(page_limit) > 50 || !/^(0|[1-9][0-9]{0,3})$/.test(page_start) || Number(page_start) > 1000) throw new RankingInputError();
    const items = publicItems(parseDouban(await this.get("https://movie.douban.com/j/search_subjects", { type, tag, sort: "recommend", page_limit: Number(page_limit), page_start: Number(page_start) }).catch(error => { throw new Error(this.safeFailure(error).message); }), type));
    return { data: items.map(item => ({ id: item.id.slice(7), title: item.title, cover: item.cover, url: item.url, rate: item.score === undefined ? "" : String(item.score), is_new: item.isNew === true, cover_x: 0, cover_y: 0, episodes_info: "", playable: false })) };
  }
}
export const mediaRankingService = new MediaRankingService();
