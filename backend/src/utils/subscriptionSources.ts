export type SourceStatus = "healthy" | "invalid" | "unknown" | "auth_required";
export interface SubscriptionBackupSource { id: string; shareUrl: string; receiveCode: string; sourceFolderId: string; sourceFolderName: string; }
export interface SubscriptionSourceProtection {
  mode: "off" | "periodic" | "before_run" | "both"; intervalMinutes: number; beforeRunMinutes: number; backupSources: SubscriptionBackupSource[];
  search: { enabled: boolean; keyword: string; expectedTitle: string; year?: number; season?: number };
}
export interface SubscriptionSourceHealth {
  checkedAt?: string; nextCheckAt?: string; activeSourceId?: string;
  sources: { id: string; status: SourceStatus; message: string; checkedAt: string }[];
  candidates?: unknown[]; message?: string; lastScannedSourceKey?: string;
}
export const defaultSourceProtection = (): SubscriptionSourceProtection => ({ mode: "off", intervalMinutes: 360, beforeRunMinutes: 30, backupSources: [], search: { enabled: false, keyword: "", expectedTitle: "" } });

export function quarkShareId(value: unknown): string {
  if (typeof value !== "string" || value.length > 2048) throw new Error("夸克分享链接格式不正确");
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("夸克分享链接格式不正确"); }
  const match = url.pathname.match(/^\/s\/([A-Za-z0-9_-]+)\/?$/);
  if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "pan.quark.cn" || url.username || url.password || url.port || !match) throw new Error("仅支持 HTTPS 夸克分享链接");
  return match[1];
}
const record = (value: unknown): Record<string, unknown> => { if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("来源保护配置格式无效"); return value as Record<string, unknown>; };
const boundedText = (value: unknown, max: number, fallback = ""): string => { if (value === undefined) return fallback; if (typeof value !== "string" || value.length > max || /[\x00-\x1f]/.test(value)) throw new Error("来源保护字段格式无效或过长"); return value.trim(); };
function integer(value: unknown, fallback: number, min: number, max: number): number { const result = value === undefined ? fallback : value; if (typeof result !== "number" || !Number.isInteger(result) || result < min || result > max) throw new Error(`来源检查参数须为 ${min}–${max} 的整数`); return result; }
export function normalizeSourceProtection(input: unknown, primaryUrl?: string): SubscriptionSourceProtection {
  if (input === undefined || input === null) return defaultSourceProtection();
  const data = record(input), search = data.search === undefined ? {} : record(data.search);
  const mode = data.mode === undefined ? "off" : data.mode;
  if (typeof mode !== "string" || !["off", "periodic", "before_run", "both"].includes(mode)) throw new Error("来源检查模式无效");
  if (data.backupSources !== undefined && !Array.isArray(data.backupSources)) throw new Error("备用来源须为列表");
  const backups = (data.backupSources || []) as unknown[];
  if (backups.length > 5) throw new Error("最多可配置 5 个备用夸克来源");
  const ids = new Set(["primary"]), urls = new Set(primaryUrl ? [quarkShareId(primaryUrl)] : []);
  const backupSources = backups.map((entry) => {
    const source = record(entry), id = boundedText(source.id, 80), shareUrl = boundedText(source.shareUrl, 2048);
    if (!/^[A-Za-z0-9_-]+$/.test(id) || ids.has(id)) throw new Error("备用来源 ID 无效或重复");
    const shareId = quarkShareId(shareUrl);
    if (urls.has(shareId)) throw new Error("备用分享链接不能与主来源或其他备用重复");
    ids.add(id); urls.add(shareId);
    const sourceFolderId = boundedText(source.sourceFolderId, 200, "0") || "0";
    if (!/^[A-Za-z0-9_-]+$/.test(sourceFolderId)) throw new Error("备用来源目录 ID 无效");
    return { id, shareUrl: `https://pan.quark.cn/s/${shareId}`, receiveCode: boundedText(source.receiveCode, 32), sourceFolderId, sourceFolderName: boundedText(source.sourceFolderName, 300, "分享根目录") };
  });
  if (search.enabled !== undefined && typeof search.enabled !== "boolean") throw new Error("自动搜索开关格式无效");
  const keyword = boundedText(search.keyword, 160), expectedTitle = boundedText(search.expectedTitle, 160);
  if (search.enabled === true && !expectedTitle) throw new Error("启用自动搜索前请填写预期作品名称");
  return { mode: mode as SubscriptionSourceProtection["mode"], intervalMinutes: integer(data.intervalMinutes, 360, 5, 10080), beforeRunMinutes: integer(data.beforeRunMinutes, 30, 1, 1440), backupSources, search: { enabled: search.enabled === true, keyword, expectedTitle, ...(search.year === undefined ? {} : { year: integer(search.year, 2000, 1800, 2199) }), ...(search.season === undefined ? {} : { season: integer(search.season, 1, 0, 99) }) } };
}

export class QuarkShareReadError extends Error {
  readonly sourceStatus: Exclude<SourceStatus, "healthy">;
  constructor(sourceStatus: Exclude<SourceStatus, "healthy">, message: string) { super(message); this.name = "QuarkShareReadError"; this.sourceStatus = sourceStatus; }
}
export class QuarkSaveRejectedError extends Error { constructor() { super("夸克明确返回转存失败；请核对网盘是否存在部分文件后再恢复订阅"); this.name = "QuarkSaveRejectedError"; } }
/** Only explicit provider statements establish invalidity; generic failures never do. */
export function providerShareFailure(body: unknown): QuarkShareReadError {
  const data = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const message = [data.message, data.msg, data.error].filter((value) => typeof value === "string").join(" ");
  if (/未登[录陸]|请[先]?登[录陸]|登[录陸].{0,8}(过期|失效)|cookie.{0,8}(过期|失效)/i.test(message) || Number(data.status) === 401) return new QuarkShareReadError("auth_required", "夸克登录状态不可用，请更新 Cookie 后重新检测");
  if (/提取码|访问码|passcode/i.test(message)) return new QuarkShareReadError("unknown", "分享需要正确提取码，请核对该来源的提取码");
  if (/(分享|链接).{0,12}(已取消|已失效|不存在|已过期|被删除|违规)|已(取消|失效|过期).{0,8}(分享|链接)/.test(message)) return new QuarkShareReadError("invalid", "夸克已明确返回分享失效、取消或不存在");
  return new QuarkShareReadError("unknown", "暂时无法确认分享状态，请稍后重试或人工核对");
}
export function classifySourceFailure(error: unknown): { status: Exclude<SourceStatus, "healthy">; message: string } {
  if (error instanceof QuarkShareReadError) return { status: error.sourceStatus, message: error.message };
  const value = error && typeof error === "object" ? error as { code?: string; response?: { status?: number }; message?: string } : {};
  if (value.response?.status === 401 || /请先设置夸克网盘\s*Cookie/i.test(value.message || "")) return { status: "auth_required", message: "请先添加或更新夸克网盘 Cookie，再检测来源" };
  if (["EAI_AGAIN", "ENOTFOUND", "ECONNREFUSED", "ETIMEDOUT", "ECONNABORTED", "ECONNRESET"].includes(String(value.code))) return { status: "unknown", message: "网络或 DNS 暂时异常，不能据此判断分享失效" };
  return { status: "unknown", message: value.response?.status === 403 ? "夸克暂时拒绝访问，不能据此判断分享失效或 Cookie 过期" : "暂时无法读取来源，未判定为失效；请稍后检测" };
}

export function sourceKey(source: Pick<SubscriptionBackupSource, "shareUrl" | "sourceFolderId">): string { return `${quarkShareId(source.shareUrl)}:${source.sourceFolderId || "0"}`; }
export function nextSourceCheck(protection: SubscriptionSourceProtection, nextRunAt: Date | string | undefined, checkedAt?: string, now = new Date()): string | undefined {
  if (protection.mode === "off") return undefined;
  const next: number[] = [], checked = checkedAt ? Date.parse(checkedAt) : NaN;
  if (protection.mode === "periodic" || protection.mode === "both") next.push((Number.isFinite(checked) ? checked : now.getTime()) + protection.intervalMinutes * 60000);
  if (protection.mode === "before_run" || protection.mode === "both") {
    const run = nextRunAt ? new Date(nextRunAt).getTime() : NaN, before = run - protection.beforeRunMinutes * 60000;
    if (Number.isFinite(before) && (!Number.isFinite(checked) || checked < before)) next.push(Math.max(before, now.getTime()));
  }
  return next.length ? new Date(Math.min(...next)).toISOString() : undefined;
}
