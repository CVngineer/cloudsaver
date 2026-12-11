import { injectable } from "inversify";
import axios, { AxiosInstance } from "axios";
import tunnel from "tunnel";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import GlobalSetting from "../models/GlobalSetting";
import { GlobalSettingAttributes } from "../models/GlobalSetting";
import { decryptSecret } from "../utils/secret";
import { normalizePosterQuery, selectPosterUrl } from "../utils/posterMatching";
import { logger } from "../utils/logger";

interface CachedPoster { value: string | null; expiresAt: number }

function isPublicAddress(address: string): boolean {
  const normalized = address.toLowerCase().split("%", 1)[0];
  if (isIP(normalized) === 4) {
    const octets = normalized.split(".").map(Number);
    const [a, b] = octets;
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127));
  }
  if (isIP(normalized) === 6) {
    // Accept only global unicast IPv6; this also excludes IPv4-mapped local addresses.
    return /^[23][0-9a-f]{0,3}:/.test(normalized);
  }
  return false;
}

@injectable()
export class ImageService {
  private axiosInstance: AxiosInstance | null = null;
  private posterCache = new Map<string, CachedPoster>();
  private posterRequests = new Map<string, Promise<string | null>>();
  private activePosterRequests = 0;
  private posterRetryAt = 0;
  private posterGeneration = 0;
  private axiosInitialization: Promise<AxiosInstance> | null = null;
  private tmdbImagePrimaryRetryAt = 0;

  constructor() {
    // 移除构造函数中的初始化，改为懒加载
  }

  private async ensureAxiosInstance(): Promise<AxiosInstance> {
    if (this.axiosInstance) return this.axiosInstance;
    if (this.axiosInitialization) return this.axiosInitialization;
    const generation = this.posterGeneration;
    const initialization = (async () => {
      const settings = await GlobalSetting.findOne();
      const globalSetting = settings?.dataValues || ({} as GlobalSettingAttributes);

      const instance = axios.create({
        timeout: 30000,
        // Explicitly use only the application's configured proxy.
        proxy: false,
        headers: {
          Accept: "image/*, */*",
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36",
        },
        withCredentials: false,
        maxRedirects: 5,
        httpsAgent: globalSetting.isProxyEnabled
          ? tunnel.httpsOverHttp({
              proxy: {
                host: globalSetting.httpProxyHost,
                port: globalSetting.httpProxyPort,
                headers: {
                  "Proxy-Authorization": "",
                },
              },
            })
          : undefined,
      });

      if (generation === this.posterGeneration) this.axiosInstance = instance;
      return instance;
    })();
    this.axiosInitialization = initialization;
    try { return await initialization; } finally {
      if (this.axiosInitialization === initialization) this.axiosInitialization = null;
    }
  }

  async updateAxiosInstance(): Promise<void> {
    this.posterGeneration++;
    this.axiosInstance = null;
    this.axiosInitialization = null;
    this.posterCache.clear();
    this.posterRequests.clear();
    this.posterRetryAt = 0;
    this.tmdbImagePrimaryRetryAt = 0;
    await this.ensureAxiosInstance();
  }

  async getImages(url: string): Promise<any> {
    const original = await this.validateImageUrl(url);
    const isTmdbPoster = original.protocol === "https:" && original.hostname === "image.tmdb.org"
      && !original.port && !original.search
      && /^\/t\/p\/(?:w\d+|h\d+|original)\/[a-zA-Z0-9._-]+$/.test(original.pathname);
    if (!isTmdbPoster) return this.fetchValidatedImage(original);
    // image.tmdb.org currently points to this TMDB-owned Bunny CDN pull zone.
    // Retain TLS verification and validate each destination; no fixed IP/DNS changes.
    const cdn = new URL(original.toString());
    cdn.hostname = "tmdb-image-prod.b-cdn.net";
    const signal = AbortSignal.timeout(12000);
    const candidates = this.tmdbImagePrimaryRetryAt > Date.now() ? [cdn] : [original, cdn];
    for (let index = 0; index < candidates.length; index++) {
      try {
        const target = index === 0 && candidates[index] === original ? original : await this.validateImageUrl(candidates[index].toString());
        return await this.fetchValidatedImage(target, signal);
      } catch (error) {
        const status = axios.isAxiosError(error) ? error.response?.status : undefined;
        if (signal.aborted || (status && status < 500) || index === candidates.length - 1) throw error;
        this.tmdbImagePrimaryRetryAt = Date.now() + 60000;
      }
    }
    throw new Error("海报图片暂时不可用");
  }

  private async fetchValidatedImage(initialTarget: URL, signal?: AbortSignal): Promise<any> {
    const axiosInstance = await this.ensureAxiosInstance();
    let target = initialTarget;
    for (let redirects = 0; redirects <= 3; redirects++) {
      const response = await axiosInstance.get(target.toString(), {
        responseType: "stream",
        ...(signal ? { signal, timeout: 5000 } : {}),
        validateStatus: (status) => status >= 200 && status < 400,
        maxRedirects: 0,
        headers: { Referer: target.hostname.endsWith(".doubanio.com") ? "https://movie.douban.com/" : target.origin },
      });
      if (response.status < 300) {
        const length = Number(response.headers["content-length"] || 0);
        if (length > 12 * 1024 * 1024) {
          response.data.destroy();
          throw new Error("图片文件过大");
        }
        return response;
      }
      response.data.destroy();
      const location = response.headers.location;
      if (!location || redirects === 3) throw new Error("图片地址重定向失败");
      target = await this.validateImageUrl(new URL(location, target).toString());
    }
    throw new Error("图片地址重定向过多");
  }

  private async validateImageUrl(value: string): Promise<URL> {
    let target: URL;
    try { target = new URL(value); } catch { throw new Error("图片地址无效"); }
    if (!["http:", "https:"].includes(target.protocol) || target.username || target.password) throw new Error("仅支持有效的 HTTP/HTTPS 图片地址");
    if (target.hostname === "localhost" || target.hostname.endsWith(".local") || target.hostname.endsWith(".internal")) throw new Error("不支持本地网络图片地址");
    const hostname = target.hostname.replace(/^\[|\]$/g, "");
    const addresses = isIP(hostname) ? [{ address: hostname }] : await lookup(hostname, { all: true, verbatim: true });
    if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) throw new Error("不支持本地网络图片地址");
    return target;
  }

  async searchPoster(title: string, year?: string): Promise<string | null> {
    const query = normalizePosterQuery(title, year);
    if (!query) return null;
    const cacheKey = query.cacheKey;
    const cached = this.posterCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    const pending = this.posterRequests.get(cacheKey);
    if (pending) return pending;
    // Optional enrichment must never exhaust sockets or queue beyond the browser's deadline.
    if (this.posterRetryAt > Date.now() || this.activePosterRequests >= 4) return null;
    const generation = this.posterGeneration;
    this.activePosterRequests++;
    let cacheTtl = 10 * 60 * 1000;
    const request = (async () => {
      const settings = await GlobalSetting.findOne();
      const apiKey = decryptSecret(String(settings?.getDataValue("tmdbApiKey") || "")).trim();
      if (!apiKey) { cacheTtl = 0; return null; }
      const api = await this.ensureAxiosInstance();
      // Both are TMDB service domains. Keep certificate verification and the original
      // hostname; never work around a DNS/network problem with hardcoded IPs or insecure TLS.
      const endpoints = ["https://api.tmdb.org/3/search/multi", "https://api.themoviedb.org/3/search/multi"];
      const signal = AbortSignal.timeout(9000);
      for (let index = 0; index < endpoints.length; index++) {
        try {
          const response = await api.get(endpoints[index], {
            timeout: 4000, signal, maxRedirects: 0,
            headers: { Accept: "application/json", ...(apiKey.includes(".") ? { Authorization: "Bearer " + apiKey } : {}) },
            params: { ...(apiKey.includes(".") ? {} : { api_key: apiKey }), query: query.title, language: "zh-CN", include_adult: false },
          });
          return selectPosterUrl(query, response.data?.results);
        } catch (error) {
          const status = axios.isAxiosError(error) ? error.response?.status : undefined;
          if (signal.aborted || (status && status < 500) || index === endpoints.length - 1) throw error;
        }
      }
      return null;
    })().catch((error: unknown) => {
      // Transient failures must not become a four-hour "no match" cache entry.
      cacheTtl = 0;
      const status = axios.isAxiosError(error) ? error.response?.status : undefined;
      const retryMs = status === 401 || status === 403 ? 60000 : status === 429 ? 60000 : 15000;
      if (generation === this.posterGeneration) {
        const shouldLog = this.posterRetryAt <= Date.now();
        this.posterRetryAt = Date.now() + retryMs;
        if (shouldLog) logger.warn("TMDB poster lookup unavailable", {
          category: status === 401 || status === 403 ? "authentication" : status === 429 ? "rate-limit" : "network",
          status: status || null, retrySeconds: retryMs / 1000,
        });
      }
      return null;
    }).then((value) => {
      if (generation === this.posterGeneration && cacheTtl) {
        this.posterCache.set(cacheKey, { value, expiresAt: Date.now() + (value ? 24 * 60 * 60 * 1000 : cacheTtl) });
        if (this.posterCache.size > 1000) this.posterCache.delete(this.posterCache.keys().next().value as string);
      }
      return value;
    }).finally(() => {
      this.activePosterRequests--;
      if (this.posterRequests.get(cacheKey) === request) this.posterRequests.delete(cacheKey);
    });
    this.posterRequests.set(cacheKey, request);
    return request;
  }
}
