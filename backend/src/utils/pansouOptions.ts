export const pansouParams = ["channels", "conc", "refresh", "res", "src", "plugins", "cloud_types", "ext", "filter"];
export const pansouDisplayFields = ["note", "source", "datetime", "tags", "password", "link_datetime", "work_title", "message_id", "unique_id", "channel"];

export function validatePansouOptions(value: unknown): Record<string, any> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Pansou 参数必须为对象");
  const options = value as Record<string, any>;
  if (!Array.isArray(options.enabled) || options.enabled.some((key: unknown) => typeof key !== "string" || !pansouParams.includes(key))) throw new Error("Pansou 启用参数列表无效");
  const result: Record<string, any> = { enabled: [...new Set(options.enabled)] };
  for (const key of pansouParams) {
    if (options[key] === undefined) continue;
    const item = options[key];
    if (["channels", "plugins", "cloud_types"].includes(key) && (!Array.isArray(item) || item.some((entry: unknown) => typeof entry !== "string"))) throw new Error(`${key} 必须为字符串列表`);
    if (key === "conc" && (!Number.isInteger(item) || item < 1 || item > 100)) throw new Error("Pansou 并发数须为 1–100 的整数");
    if (key === "refresh" && typeof item !== "boolean") throw new Error("refresh 必须为布尔值");
    if (key === "res" && !["all", "results", "merge"].includes(item)) throw new Error("res 参数无效");
    if (key === "src" && !["all", "tg", "plugin"].includes(item)) throw new Error("src 参数无效");
    if (["ext", "filter"].includes(key) && (!item || typeof item !== "object" || Array.isArray(item))) throw new Error(`${key} 必须为对象`);
    if (key === "filter" && ["include", "exclude"].some((part) => item[part] !== undefined && (!Array.isArray(item[part]) || item[part].some((entry: unknown) => typeof entry !== "string")))) throw new Error("过滤关键词必须为字符串列表");
    result[key] = item;
  }
  if (JSON.stringify(result).length > 65536) throw new Error("Pansou 配置过长");
  return result;
}
