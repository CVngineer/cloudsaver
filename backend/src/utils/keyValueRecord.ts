// Accept legacy JSON strings and the character-index objects produced by old editors.
export function normalizeKeyValueRecord(value: unknown): Record<string, string> {
  let parsed = value;
  for (let depth = 0; depth < 8; depth += 1) {
    if (typeof parsed === "string") {
      if (!parsed.trim()) return {};
      try { parsed = JSON.parse(parsed); continue; }
      catch { throw new Error("请求头或 URL 参数不是有效的 JSON 对象"); }
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      if (parsed == null) return {};
      throw new Error("请求头和 URL 参数必须为键值对象");
    }
    const entries = Object.entries(parsed);
    if (entries.length && entries.every(([key, entry], index) => key === String(index) && typeof entry === "string" && entry.length === 1)) {
      parsed = entries.map(([, entry]) => entry).join("");
      continue;
    }
    return Object.fromEntries(entries.filter(([key]) => key.trim()).map(([key, entry]) => [key.trim(), typeof entry === "object" ? JSON.stringify(entry) : String(entry)]));
  }
  throw new Error("请求头或 URL 参数的 JSON 嵌套过多，请重新填写");
}
