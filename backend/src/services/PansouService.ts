import axios, { AxiosInstance } from "axios";
import { injectable } from "inversify";
import GlobalSetting from "../models/GlobalSetting";
import { decryptSecret } from "../utils/secret";
import { validatePansouOptions } from "../utils/pansouOptions";

export interface PansouSearchOptions {
  keyword: string;
  conc?: number;
  channels?: string[];
  cloudTypes?: string[];
  refresh?: boolean;
  res?: "all" | "results" | "merge";
  src?: string;
  plugins?: string[];
  ext?: Record<string, unknown>;
  filter?: { include?: string[]; exclude?: string[] };
}

export interface PansouLinkItem {
  disk_type: string;
  url: string;
  password?: string;
}

interface PansouEnvelope {
  code?: number;
  message?: string;
  data?: any;
  total?: number;
  results?: any[];
  merged_by_type?: Record<string, any[]>;
}

@injectable()
export class PansouService {
  private client: AxiosInstance | null = null;
  private baseUrl = "";
  private token = "";
  private timeout = 10000;
  private enabled = false;
  private searchOptions: Record<string, unknown> = { enabled: ["res"], res: "merge" };

  private async loadConfig(): Promise<void> {
    const setting = await GlobalSetting.findOne();
    this.baseUrl = (setting?.pansouBaseUrl || "").trim().replace(/\/$/, "");
    this.token = decryptSecret(setting?.pansouToken || "");
    this.enabled = Boolean(setting?.isPansouEnabled);
    this.timeout = Math.max(1000, Math.min(60000, Number(setting?.pansouCheckTimeout || 10000)));
    this.searchOptions = setting?.pansouSearchOptions && typeof setting.pansouSearchOptions === "object"
      ? setting.pansouSearchOptions
      : { enabled: ["res"], res: "merge" };
    this.client = this.baseUrl
      ? axios.create({
          baseURL: this.baseUrl,
          timeout: this.timeout,
          headers: this.token ? { Authorization: `Bearer ${this.token}` } : undefined,
        })
      : null;
  }

  private ensureClient(): AxiosInstance {
    if (!this.client) {
      throw new Error("Pansou 未配置或未启用");
    }
    return this.client;
  }

  private unwrap(response: PansouEnvelope): any {
    if (typeof response.code === "number" && ![0, 200].includes(response.code)) {
      throw new Error(response.message || `Pansou 请求失败 (${response.code})`);
    }
    return response.data && typeof response.data === "object"
      ? response.data
      : response;
  }

  async search(options: PansouSearchOptions): Promise<any> {
    await this.loadConfig();
    const client = this.ensureClient();
    if (!this.enabled) {
      throw new Error("Pansou 未启用");
    }
    if (!options.keyword?.trim()) {
      throw new Error("搜索关键词不能为空");
    }
    const payload: Record<string, unknown> = { kw: options.keyword.trim() };
    const enabled = new Set(Array.isArray(this.searchOptions.enabled) ? this.searchOptions.enabled.map(String) : ["res"]);
    const params: Record<string, unknown> = {
      channels: this.searchOptions.channels,
      conc: this.searchOptions.conc,
      refresh: this.searchOptions.refresh,
      res: this.searchOptions.res || "merge",
      src: this.searchOptions.src,
      plugins: this.searchOptions.plugins,
      cloud_types: this.searchOptions.cloud_types,
      ext: this.searchOptions.ext,
      filter: this.searchOptions.filter,
    };
    for (const [key, value] of Object.entries(params)) {
      if (!enabled.has(key) || value === undefined || value === null || value === "") continue;
      if (Array.isArray(value) && value.length === 0) continue;
      payload[key] = value;
    }
    const override: Record<string, unknown> = { channels: options.channels, conc: options.conc, cloud_types: options.cloudTypes, refresh: options.refresh, res: options.res, src: options.src, plugins: options.plugins, ext: options.ext, filter: options.filter };
    for (const [key, value] of Object.entries(override)) if (value !== undefined) payload[key] = value;
    validatePansouOptions({ ...payload, enabled: Object.keys(payload).filter((key) => key !== "kw") });

    const response = await client.post<PansouEnvelope>("/api/search", payload, { timeout: 60000 });
    const data = this.unwrap(response.data);
    return {
      total: Number(data.total || 0),
      results: Array.isArray(data.results) ? data.results : [],
      merged_by_type: data.merged_by_type || {},
      res: payload.res || "merge",
    };
  }

  async checkLinks(items: PansouLinkItem[], extra: { proxy?: string; viewToken?: string } = {}) {
    await this.loadConfig();
    const client = this.ensureClient();
    if (!this.enabled) {
      throw new Error("Pansou 未启用");
    }
    if (!Array.isArray(items) || items.length === 0) {
      throw new Error("至少提供一个待检测链接");
    }
    if (items.length > 256) {
      throw new Error("单次最多检测 256 个链接");
    }
    if (items.some((item) => !item || typeof item.url !== "string" || typeof item.disk_type !== "string")) throw new Error("待检测链接参数无效");
    try {
      const response = await client.post<PansouEnvelope>("/api/check/links", {
        items,
        ...(extra.proxy ? { proxy_url: extra.proxy } : {}),
        ...(extra.viewToken ? { view_token: extra.viewToken } : {}),
      });
      const data = this.unwrap(response.data);
      if (!Array.isArray(data.results) || !data.results.length) throw new Error("Pansou 未返回检测结果，请检查服务版本和检测接口");
      return { results: data.results };
    } catch (error) {
      if (axios.isAxiosError(error)) {
        if (error.code === "ECONNABORTED" || error.code === "ETIMEDOUT") throw new Error(`Pansou 检测超过 ${this.timeout / 1000} 秒，暂无法确认链接状态；可跳转人工确认，或在设置中延长检测超时`);
        throw new Error(`Pansou 检测请求失败${error.response ? `（HTTP ${error.response.status}）` : "，请检查本地服务连接"}`);
      }
      throw error;
    }
  }

  async health() {
    await this.loadConfig();
    const client = this.ensureClient();
    const response = await client.get("/api/health");
    return response.data?.data || response.data;
  }
}

