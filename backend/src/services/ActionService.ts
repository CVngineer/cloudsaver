import axios, { AxiosRequestConfig, AxiosResponse } from "axios";
import { injectable } from "inversify";
import AutomationAction, { ActionTrigger } from "../models/AutomationAction";
import ActionLog from "../models/ActionLog";
import QuarkSubscription from "../models/QuarkSubscription";
import sequelize from "../config/database";
import { normalizeKeyValueRecord as parseRecord } from "../utils/keyValueRecord";

export interface ActionContext {
  title?: string;
  cloudType?: string;
  shareUrl?: string;
  savePathId?: string;
  savePathName?: string;
  resource?: unknown;
  subscription?: unknown;
  [key: string]: unknown;
}

function contextValue(key: string, context: ActionContext): unknown {
  return key.split(".").reduce<unknown>((current, part) => {
    if (current && typeof current === "object") return (current as Record<string, unknown>)[part];
    return undefined;
  }, context);
}

function interpolate(value: string, context: ActionContext): string {
  return value.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, key: string) => {
    const result = contextValue(key, context);
    if (result === undefined || result === null) return "";
    return typeof result === "string" ? result : JSON.stringify(result);
  });
}

function interpolateJson(value: unknown, context: ActionContext): unknown {
  if (typeof value === "string") {
    const exactVariable = value.match(/^\{\{\s*([\w.]+)\s*\}\}$/);
    if (exactVariable) return contextValue(exactVariable[1], context) ?? "";
    return interpolate(value, context);
  }
  if (Array.isArray(value)) return value.map((item) => interpolateJson(item, context));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, interpolateJson(item, context)]));
  }
  return value;
}

function redactSensitive(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSensitive);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, /authorization|cookie|token|secret|password|api[-_]?key/i.test(key) ? "********" : redactSensitive(entry)]));
  return value;
}

function requestFailureMessage(error: unknown): string {
  // Axios errors may retain URLs, headers, request bodies, and credentials.
  if (error && typeof error === "object") {
    const detail = error as { code?: unknown; response?: { status?: unknown } };
    if (detail.code === "ECONNABORTED" || detail.code === "ETIMEDOUT") return "动作请求超时，请检查目标服务状态";
    const status = detail.response?.status;
    if (typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599) {
      return `动作请求失败（HTTP ${status}）`;
    }
  }
  return "动作请求失败，请检查目标地址或网络";
}

@injectable()
export class ActionService {
  async list(userId: string) {
    const actions = await AutomationAction.findAll({ where: { userId }, order: [["id", "DESC"]] });
    return actions.map((action) => {
      const data = action.toJSON();
      try { return { ...data, headers: parseRecord(data.headers), queryParams: parseRecord(data.queryParams) }; }
      catch { return { ...data, headers: {}, queryParams: {}, configurationError: "旧请求参数损坏，请重新填写请求头和 URL 参数后保存" }; }
    });
  }

  async save(userId: string, input: Partial<AutomationAction>) {
    if (!String(input.name || "").trim()) throw new Error("请填写动作名称");
    const method = String(input.method || "POST").toUpperCase();
    if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)) throw new Error("不支持的请求方法");
    const trigger = input.trigger || "manual";
    if (!["manual", "save_success", "subscription_new"].includes(trigger)) throw new Error("不支持的动作触发条件");
    let url: URL;
    try { url = new URL(String(input.url || "")); } catch { throw new Error("请求地址格式无效"); }
    if (!["http:", "https:"].includes(url.protocol)) throw new Error("请求地址仅支持 HTTP 或 HTTPS");
    const data = {
      ...input,
      name: String(input.name).trim(),
      method,
      trigger,
      userId,
      headers: parseRecord(input.headers),
      queryParams: parseRecord(input.queryParams),
      body: typeof input.body === "string" ? input.body : JSON.stringify(input.body ?? {}),
    } as any;
    if (Object.keys(data.headers).length > 100 || Object.keys(data.queryParams).length > 100) throw new Error("请求头和 URL 参数每类最多 100 项");
    if (data.body.length > 65536) throw new Error("请求体不能超过 64 KB");
    for (const [key, max] of [["delaySeconds", 3600], ["retryCount", 10], ["retryDelaySeconds", 300]] as const) {
      if (data[key] !== undefined && (!Number.isInteger(data[key]) || data[key] < 0 || data[key] > max)) throw new Error(`${key} 须为 0–${max} 的整数`);
    }
    if (input.id) {
      const action = await AutomationAction.findOne({ where: { id: input.id, userId } });
      if (!action) throw new Error("动作不存在");
      await action.update(data);
      return action;
    }
    return AutomationAction.create(data);
  }

  async remove(userId: string, id: number) {
    const action = await AutomationAction.findOne({ where: { id, userId } });
    if (!action) throw new Error("动作不存在");
    await sequelize.transaction(async (transaction) => {
      await QuarkSubscription.update({ actionId: null }, { where: { userId, actionId: id }, transaction });
      await ActionLog.destroy({ where: { userId, actionId: id }, transaction });
      await action.destroy({ transaction });
    });
    return { message: "动作已删除" };
  }

  async logs(userId: string, actionId: number) {
    return ActionLog.findAll({ where: { userId, actionId }, order: [["createdAt", "DESC"]], limit: 100 });
  }

  async execute(actionId: number, userId: string, trigger: ActionTrigger, context: ActionContext) {
    const action = await AutomationAction.findOne({ where: { id: actionId, userId, enabled: true } });
    if (!action) throw new Error("动作不存在或已停用");
    // An authenticated manual run is an explicit override for every configured trigger.
    // Automatic events must still match the action's configured trigger exactly.
    if (trigger !== "manual" && action.trigger !== trigger) throw new Error("该动作的触发条件与当前操作不匹配");
    if (action.delaySeconds > 0) await new Promise((resolve) => setTimeout(resolve, action.delaySeconds * 1000));
    const headers = Object.fromEntries(Object.entries(parseRecord(action.headers)).map(([key, value]) => [key, interpolate(String(value), context)]));
    let body: unknown;
    if (action.contentType === "json") {
      try { body = interpolateJson(JSON.parse(action.body || "{}"), context); }
      catch { throw new Error("动作请求体不是有效 JSON"); }
      headers["content-type"] ||= "application/json";
    } else if (action.contentType === "form") {
      headers["content-type"] ||= "application/x-www-form-urlencoded";
      body = new URLSearchParams(interpolate(action.body || "", context)).toString();
    } else {
      headers["content-type"] ||= "text/plain";
      body = interpolate(action.body || "", context);
    }
    const url = new URL(interpolate(action.url, context));
    if (url.username || url.password) throw new Error("请求地址不能内嵌用户名或密码");
    for (const [key, value] of Object.entries(parseRecord(action.queryParams))) {
      url.searchParams.set(interpolate(key, context), interpolate(String(value), context));
    }
    const requestUrl = url.toString();
    const safeUrl = new URL(requestUrl);
    for (const key of [...safeUrl.searchParams.keys()]) if (/authorization|cookie|token|secret|password|api[-_]?key/i.test(key)) safeUrl.searchParams.set(key, "********");
    let safeBody = body;
    if (action.contentType === "json") {
      safeBody = redactSensitive(body);
    } else if (typeof body === "string" && action.contentType === "form") {
      const form = new URLSearchParams(body);
      for (const key of [...form.keys()]) if (/authorization|cookie|token|secret|password|api[-_]?key/i.test(key)) form.set(key, "********");
      safeBody = form.toString();
    }
    const safeHeaders = Object.fromEntries(Object.entries(headers).map(([key, value]) => (/authorization|cookie|token|secret/i.test(key) ? [key, "********"] : [key, value])));
    const request = JSON.stringify({ method: action.method, url: safeUrl.toString(), headers: safeHeaders, body: safeBody });
    let lastError = "";
    let successfulResponse: AxiosResponse | undefined;
    for (let attempt = 0; attempt <= action.retryCount; attempt += 1) {
      try {
        successfulResponse = await axios.request({ method: action.method, url: requestUrl, headers, data: body, timeout: 30000 } as AxiosRequestConfig);
        break;
      } catch (error) {
        lastError = requestFailureMessage(error);
        if (attempt < action.retryCount && action.retryDelaySeconds > 0) await new Promise((resolve) => setTimeout(resolve, action.retryDelaySeconds * 1000));
      }
    }
    if (successfulResponse) {
      const { status, data } = successfulResponse;
      // The remote side has already accepted the request. A local log failure
      // must never replay that side effect through the HTTP retry policy.
      try {
        await ActionLog.create({ actionId, userId, trigger, status: "success", request, response: JSON.stringify({ status, data: redactSensitive(data) }).slice(0, 20000), error: "" });
      } catch { return { status, data, logRecorded: false }; }
      return { status, data };
    }
    try { await ActionLog.create({ actionId, userId, trigger, status: "failed", request, response: "", error: lastError }); }
    catch { /* A logging failure must not replace the sanitized request error. */ }
    throw new Error(lastError || "动作执行失败");
  }
}
