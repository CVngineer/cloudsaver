import { createHash } from "node:crypto";
import { PansouService } from "./PansouService";

export interface SubscriptionSourceSearchConfig {
  enabled: boolean;
  keyword: string;
  expectedTitle: string;
  year?: number;
  season?: number;
}

export type SubscriptionSourceSearchOverride = Omit<SubscriptionSourceSearchConfig, "enabled">;

export interface SubscriptionSourceSearchInput {
  search: SubscriptionSourceSearchConfig;
  existingShareUrls?: string[];
  preserveSearchHits?: boolean;
}

export interface SubscriptionSourceCandidate {
  id: string;
  title: string;
  shareUrl: string;
  receiveCode: string;
  source: string;
  sources: SubscriptionCandidateSource[];
  sourceFolderId: "0";
  sourceFolderName: "分享根目录";
  confidence: "strict" | "candidate";
  reason: string;
}

export class SubscriptionSourceSearchError extends Error {
  constructor(readonly code: "SOURCE_SEARCH_INVALID" | "SOURCE_SEARCH_FAILED") {
    super(code === "SOURCE_SEARCH_INVALID"
      ? "请填写有效的搜索关键词、作品名称及年份/季数"
      : "候选来源搜索暂时失败，请检查 PanSou 配置或稍后重试");
    this.name = "SubscriptionSourceSearchError";
  }
}

export interface SubscriptionCandidateSource {
  source?: string;
  plugin?: string;
  channel?: string;
  channelId?: string;
}

type RecordValue = Record<string, unknown>;
const MAX_ENTRIES = 2000;
const MAX_LINKS = 5000;
const MAX_CANDIDATES = 50;
const MAX_CANDIDATE_SOURCES = 12;
const unsafeText = /[\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069<>]/;
const comparable = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
const asRecord = (value: unknown): RecordValue | undefined => value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : undefined;
function cleanText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string" || value.length > max || unsafeText.test(value)) return undefined;
  const text = value.normalize("NFKC").trim();
  return text && text.length <= max && !unsafeText.test(text) ? text : undefined;
}

/** A manual request is a temporary query, never an update to source protection. */
export function normalizeManualSourceSearchRequest(input: unknown): SubscriptionSourceSearchConfig | undefined {
  if (input === undefined) return undefined;
  const request = asRecord(input);
  if (!request || Object.keys(request).some((key) => key !== "search")) throw new SubscriptionSourceSearchError("SOURCE_SEARCH_INVALID");
  if (!Object.prototype.hasOwnProperty.call(request, "search")) return undefined;
  const search = asRecord(request.search);
  if (!search || Object.keys(search).some((key) => !["keyword", "expectedTitle", "year", "season"].includes(key))) throw new SubscriptionSourceSearchError("SOURCE_SEARCH_INVALID");
  if (search.keyword !== undefined && (typeof search.keyword !== "string" || search.keyword.length > 160 || unsafeText.test(search.keyword))) throw new SubscriptionSourceSearchError("SOURCE_SEARCH_INVALID");
  const expectedTitle = cleanText(search.expectedTitle, 160);
  const keyword = search.keyword === undefined || (typeof search.keyword === "string" && !search.keyword.trim()) ? expectedTitle : cleanText(search.keyword, 160);
  return prepareSearch({ enabled: false, keyword, expectedTitle, year: search.year, season: search.season }).search;
}

/** Only canonical Quark share URLs leave this boundary; queries cannot become fetch targets. */
export function canonicalSubscriptionShareUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2048 || unsafeText.test(value)) return null;
  const raw = value.trim();
  const match = /^https:\/\/pan\.quark\.cn(?::443)?\/s\/([A-Za-z0-9_-]{4,128})\/?(?:[?#].*)?$/i.exec(raw);
  if (!match) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.hostname !== "pan.quark.cn" || url.port || url.username || url.password) return null;
    return `https://pan.quark.cn/s/${match[1]}`;
  } catch { return null; }
}

function chineseNumber(value: string): number | undefined {
  if (/^\d{1,3}$/.test(value)) return Number(value);
  const digits: Record<string, number> = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  if (value === "十") return 10;
  if (value.includes("十")) {
    const parts = value.split("十");
    if (parts.length !== 2 || parts.some(part => part.length > 1)) return undefined;
    const tens = parts[0] ? digits[parts[0]] : 1;
    const units = parts[1] ? digits[parts[1]] : 0;
    return tens === undefined || units === undefined ? undefined : tens * 10 + units;
  }
  return value.length === 1 ? digits[value] : undefined;
}

interface ParsedTitle {
  text: string;
  years: Set<number>;
  seasons: Set<number>;
  seasonRange: boolean;
  edition?: "US" | "GB" | "conflict";
}

/** Remove only recognized release metadata, never an arbitrary subtitle after a dash. */
function parseTitle(value: string): ParsedTitle {
  let text = value.normalize("NFKC");
  const years = new Set<number>(), seasons = new Set<number>();
  let seasonRange = false;
  const us = /美版|美国版|美剧/.test(text), gb = /英版|英国版|英剧/.test(text);
  const edition = us && gb ? "conflict" : us ? "US" : gb ? "GB" : undefined;
  text = text.replace(/[([【]\s*((?:18|19|20|21)\d{2})\s*[)\]】]/g, (_all, year: string) => { years.add(Number(year)); return " "; });
  text = text.replace(/(?<![A-Za-z0-9])S(\d{1,3})(?:[ ._-]*E\d{1,4})?(?:\s*[-~—至到]\s*S?(\d{1,3})(?:[ ._-]*E\d{1,4})?)?(?![A-Za-z0-9])/gi, (_all, first: string, last?: string) => {
    seasons.add(Number(first));
    if (last !== undefined) { seasons.add(Number(last)); seasonRange = true; }
    return " ";
  });
  text = text.replace(/(第|全|共)?\s*([0-9一二三四五六七八九十零〇两]+)(?:\s*[-~—至到]\s*(?:第\s*)?([0-9一二三四五六七八九十零〇两]+))?\s*季/g, (all, prefix: string | undefined, first: string, last?: string) => {
    const start = chineseNumber(first), end = last === undefined ? undefined : chineseNumber(last);
    if (start === undefined || (last !== undefined && end === undefined)) return all;
    seasons.add(start);
    if (end !== undefined) seasons.add(end);
    if (last !== undefined || prefix === "全" || prefix === "共") seasonRange = true;
    return " ";
  });
  text = text.replace(/(?:第|全|共|更新至|更至)\s*[0-9一二三四五六七八九十百零〇两]+(?:\s*[-~—至到]\s*[0-9一二三四五六七八九十百零〇两]+)?\s*[集话]|(?<![A-Za-z0-9])(?:EP?|EPISODE)[ ._-]*\d{1,4}(?![A-Za-z0-9])/gi, " ")
    .replace(/[([【]\s*(?:夸克(?:网盘)?|Quark|美剧|英剧|日剧|韩剧|国产剧|电视剧|电影|动漫|国漫|日漫|动画|动画片|剧集|合集|全集|完结|美版|美国版|英版|英国版)\s*[)\]】]/gi, " ")
    .replace(/^(?:夸克(?:网盘)?|Quark|美剧|英剧|日剧|韩剧|国产剧|电视剧|电影|动漫|国漫|日漫|动画片?)[\s:：|｜-]+/i, "")
    .replace(/[([【]\s*(?:美版|美国版|英版|英国版)\s*[)\]】]|(?:美版|美国版|英版|英国版)/g, " ")
    .replace(/(?<![A-Za-z0-9])(?:2160P|1080P|720P|4K|8K|WEB[- ._]?DL|WEBRIP|BLU[- ._]?RAY|REMUX|HDR10?\+?|DOLBY|DV|HEVC|[XH][ .]?26[45]|AAC(?:[-_. ]?LC)?(?:[ ._-]?[257]\.[01])?)(?![A-Za-z0-9])/gi, " ")
    .replace(/\b\d+(?:\.\d+)?\s*(?:TB|GB|MB|GIB|MIB)\b/gi, " ")
    .replace(/(?:^|[\s._|｜-])(?:更新至|更新到|更至|更到|更新|更)[\s._-]*\d{1,5}(?:\s*[-~—至到]\s*\d{1,5})?\s*(?:集|话)?(?=$|[\s._()[\]【】|｜-])/g, " ")
    .replace(/^[\s|｜:：/—–-]+|[\s|｜:：/—–-]+$/g, "")
    .replace(/\s+/g, " ").trim();
  const suffix = /[\s[【(._-]*(?:中文字幕|中英(?:双语)?字幕|简繁字幕|中字字幕|中字|双语|国语|蓝光|高清|高码率|全集|合集|全季|全剧终|完结|持续更新|更新中|年番|季番|(?:更新至|更新到|更至|更到|更新|更)[\s._-]*\d{1,5}(?:\s*[-~—至到]\s*\d{1,5})?\s*(?:集|话)?)[\s\]】)._:-]*$/;
  // A bounded loop avoids nested repeated suffix groups on untrusted titles.
  for (let count = 0; count < 16; count++) {
    const next = text.replace(suffix, " ").trim();
    if (next === text) break;
    text = next;
  }
  return { text, years, seasons, seasonRange, edition };
}

/** Try bounded removals of bare release years while preserving numeric work titles. */
function matchTitle(parsed: ParsedTitle, wanted: string): Set<number> | null {
  if (comparable(parsed.text) === wanted) return new Set(parsed.years);
  const matches: { start: number; end: number; year: number }[] = [];
  const pattern = /(^|[\s._-])((?:18|19|20|21)\d{2})(?=$|[\s._()[\]【】-])/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(parsed.text))) {
    if (!parsed.text.slice(0, match.index).trim()) continue;
    matches.push({ start: match.index, end: pattern.lastIndex, year: Number(match[2]) });
    if (matches.length > 4) return null;
  }
  for (let mask = 1; mask < 1 << matches.length; mask++) {
    let text = "", offset = 0;
    const years = new Set(parsed.years);
    for (let index = 0; index < matches.length; index++) {
      const part = matches[index];
      text += parsed.text.slice(offset, part.start);
      text += mask & (1 << index) ? " " : parsed.text.slice(part.start, part.end);
      if (mask & (1 << index)) years.add(part.year);
      offset = part.end;
    }
    text += parsed.text.slice(offset);
    if (comparable(parseTitle(text).text) === wanted) return years;
  }
  return null;
}

function prepareSearch(value: unknown) {
  const config = asRecord(value);
  const keyword = cleanText(config?.keyword, 160), expectedTitle = cleanText(config?.expectedTitle, 160);
  if (!config || typeof config.enabled !== "boolean" || !keyword || !expectedTitle
    || (config.year !== undefined && (!Number.isInteger(config.year) || Number(config.year) < 1800 || Number(config.year) > 2199))
    || (config.season !== undefined && (!Number.isInteger(config.season) || Number(config.season) < 0 || Number(config.season) > 99))) throw new SubscriptionSourceSearchError("SOURCE_SEARCH_INVALID");
  const expected = parseTitle(expectedTitle), wanted = comparable(expected.text);
  if (!wanted || expected.years.size > 1 || expected.seasons.size > 1 || expected.seasonRange || expected.edition === "conflict") throw new SubscriptionSourceSearchError("SOURCE_SEARCH_INVALID");
  const year = (config.year as number | undefined) ?? [...expected.years][0];
  const season = (config.season as number | undefined) ?? [...expected.seasons][0];
  if ((config.year !== undefined && expected.years.size && !expected.years.has(Number(config.year)))
    || (config.season !== undefined && expected.seasons.size && !expected.seasons.has(Number(config.season)))) throw new SubscriptionSourceSearchError("SOURCE_SEARCH_INVALID");
  const search: SubscriptionSourceSearchConfig = { enabled: config.enabled, keyword, expectedTitle, ...(config.year === undefined ? {} : { year: config.year as number }), ...(config.season === undefined ? {} : { season: config.season as number }) };
  return { search, expected, wanted, year, season };
}

interface RawEntry { item: RecordValue; parent?: RecordValue; type?: string; }
function entriesFromResponse(value: unknown, preferResultRecords = false): RawEntry[] {
  const envelope = asRecord(value);
  const root = asRecord(envelope?.data) ?? envelope;
  if (!root) return [];
  const entries: RawEntry[] = [];
  const add = (item: unknown, parent?: RecordValue, type?: string) => {
    const record = asRecord(item);
    if (record && entries.length < MAX_LINKS) entries.push({ item: record, parent, type });
  };
  if (Array.isArray(root.results)) for (const value of root.results.slice(0, MAX_ENTRIES)) {
    const parent = asRecord(value);
    if (!parent) continue;
    if (Array.isArray(parent.links)) {
      for (const link of parent.links.slice(0, 100)) add(link, parent);
    } else add(parent);
  }
  const merged = asRecord(root.merged_by_type);
  if ((!preferResultRecords || !entries.some(entry => canonicalSubscriptionShareUrl(entry.item.url))) && merged) for (const [type, items] of Object.entries(merged).slice(0, 32)) {
    if (Array.isArray(items)) for (const item of items.slice(0, MAX_ENTRIES)) add(item, undefined, type);
  }
  return entries;
}

function titleFields(entry: RawEntry): string[] {
  const list = [entry.item.work_title, entry.item.workTitle, entry.parent?.work_title, entry.parent?.workTitle, entry.item.title, entry.parent?.title];
  return [...new Set(list.map(value => cleanText(value, 512)).filter((value): value is string => Boolean(value)))];
}
function receiveCode(entry: RawEntry): string {
  const values = [entry.item.password, entry.item.receiveCode, entry.item.receive_code, entry.parent?.password, entry.parent?.receiveCode];
  try { values.push(new URL(String(entry.item.url)).searchParams.get("pwd")); } catch { /* invalid URL is filtered before this call */ }
  return values.find((value): value is string => typeof value === "string" && /^[A-Za-z0-9]{1,32}$/.test(value)) ?? "";
}

/** Read only explicit provenance; never infer a plugin from an opaque result ID. */
function candidateSources(entry: RawEntry): SubscriptionCandidateSource[] {
  const metadataText = (value: unknown): string | undefined => {
    const text = cleanText(value, 120);
    if (!text || /(?:cookie|authorization|bearer|password|token)\s*[:=]/i.test(text)) return undefined;
    if (/^https?:\/\//i.test(text)) {
      try {
        const url = new URL(text);
        if (url.username || url.password || url.search || url.hash) return undefined;
      } catch { return undefined; }
    }
    return text;
  };
  const firstText = (...values: unknown[]) => values.map(metadataText).find(Boolean);
  const origin = (record: RecordValue, parent?: RecordValue): SubscriptionCandidateSource | undefined => {
    const source = firstText(record.source, record.source_name, record.sourceName, parent?.source, parent?.source_name, parent?.sourceName);
    const pluginRecord = asRecord(record.plugin) ?? asRecord(parent?.plugin);
    const channelRecord = asRecord(record.channel) ?? asRecord(parent?.channel);
    const plugin = firstText(record.plugin_name, record.pluginName, record.plugin, record.plugin_id, record.pluginId, pluginRecord?.name, pluginRecord?.title, pluginRecord?.id, parent?.plugin_name, parent?.pluginName, parent?.plugin, parent?.plugin_id, parent?.pluginId)
      ?? metadataText(source?.match(/^(?:plugin|插件)\s*[:：/]\s*(.+)$/i)?.[1]);
    const channel = firstText(record.channel_name, record.channelName, record.channel_title, record.channelTitle, record.channel, channelRecord?.name, channelRecord?.title, channelRecord?.username, parent?.channel_name, parent?.channelName, parent?.channel_title, parent?.channelTitle, parent?.channel)
      ?? metadataText(source?.match(/^(?:telegram|tg|channel|频道)\s*[:：/]\s*(.+)$/i)?.[1]);
    const rawChannelId = record.channel_id ?? record.channelId ?? channelRecord?.id ?? parent?.channel_id ?? parent?.channelId;
    const channelId = metadataText(typeof rawChannelId === "number" && Number.isSafeInteger(rawChannelId) ? String(rawChannelId) : rawChannelId);
    const result = { ...(source ? { source } : {}), ...(plugin ? { plugin } : {}), ...(channel ? { channel } : {}), ...(channelId ? { channelId } : {}) };
    return Object.keys(result).length ? result : undefined;
  };
  const results: SubscriptionCandidateSource[] = [];
  const add = (value: unknown, parent?: RecordValue) => {
    const record = typeof value === "string" ? { source: value } : asRecord(value);
    const item = record && origin(record, parent);
    if (item) results.push(item);
  };
  add(entry.item, entry.parent);
  if (entry.parent) add(entry.parent);
  for (const record of [entry.item, entry.parent]) {
    if (!record) continue;
    for (const key of ["sources", "source_info", "sourceInfo"]) {
      const value = record[key];
      if (Array.isArray(value)) value.slice(0, MAX_CANDIDATE_SOURCES).forEach(item => add(item));
      else if (value !== undefined) add(value);
    }
  }
  return mergeCandidateSources([], results);
}

function mergeCandidateSources(previous: SubscriptionCandidateSource[], next: SubscriptionCandidateSource[]): SubscriptionCandidateSource[] {
  const values = new Map([...previous, ...next].map(source => [JSON.stringify(source), source]));
  return [...values.entries()].sort(([left], [right]) => left.localeCompare(right)).slice(0, MAX_CANDIDATE_SOURCES).map(([, source]) => source);
}

/** Stateless candidate discovery only: no Quark calls, health claims, persistence or transfers. */
export class SubscriptionSourceSearchService {
  constructor(private readonly pansou: Pick<PansouService, "search"> = new PansouService()) {}

  async search(input: SubscriptionSourceSearchInput): Promise<SubscriptionSourceCandidate[]> {
    const { search: { keyword }, expected, wanted, year, season } = prepareSearch(input?.search);
    if (input.existingShareUrls !== undefined && (!Array.isArray(input.existingShareUrls) || input.existingShareUrls.length > 100)) throw new SubscriptionSourceSearchError("SOURCE_SEARCH_INVALID");
    const existing = new Set((input.existingShareUrls ?? []).map(canonicalSubscriptionShareUrl).filter(Boolean));
    let response: unknown;
    try { response = await this.pansou.search({ keyword, cloudTypes: ["quark"], res: "all" }); }
    catch { throw new SubscriptionSourceSearchError("SOURCE_SEARCH_FAILED"); }
    const candidates = new Map<string, SubscriptionSourceCandidate>();
    const manualCandidates: SubscriptionSourceCandidate[] = [];
    const occurrences = new Map<string, number>();
    const provenance = new Map<string, SubscriptionCandidateSource[]>();
    const contradictoryUrls = new Set<string>();
    const preserveSearchHits = input.preserveSearchHits === true;
    for (const [entryIndex, entry] of entriesFromResponse(response, preserveSearchHits).entries()) {
      const type = cleanText(entry.item.disk_type ?? entry.item.type ?? entry.type, 32)?.toLowerCase();
      if (type && type !== "quark") continue;
      const shareUrl = canonicalSubscriptionShareUrl(entry.item.url);
      if (!shareUrl || existing.has(shareUrl)) continue;
      const sources = candidateSources(entry);
      if (!preserveSearchHits) {
        const combined = mergeCandidateSources(provenance.get(shareUrl) ?? [], sources);
        provenance.set(shareUrl, combined);
      }
      const titles = titleFields(entry);
      if (!titles.length && !preserveSearchHits) continue;
      const title = titles[0] ?? "未命名候选";
      const primary = parseTitle(title);
      const primaryYears = matchTitle(primary, wanted);
      if (!primaryYears && !preserveSearchHits) {
        // A contradictory hit is not a candidate, but cannot corroborate another hit's strict claim.
        contradictoryUrls.add(shareUrl);
        const previous = candidates.get(shareUrl);
        if (previous) {
          previous.confidence = "candidate";
          previous.reason = "同一分享的作品标题不一致，请人工确认资源与目录";
        }
        continue;
      }
      const years = new Set(primaryYears ?? primary.years), seasons = new Set(primary.seasons), editions = new Set([primary.edition].filter(Boolean));
      let ambiguous = primary.seasonRange;
      let titleMismatch = !primaryYears;
      for (const title of titles.slice(1)) {
        const parsed = parseTitle(title), matchedYears = matchTitle(parsed, wanted);
        if (!matchedYears) { titleMismatch = true; ambiguous = true; }
        matchedYears?.forEach(value => years.add(value));
        parsed.seasons.forEach(value => seasons.add(value));
        if (parsed.edition) editions.add(parsed.edition);
        ambiguous ||= parsed.seasonRange;
      }
      const issues: string[] = [];
      if (titleMismatch) issues.push("搜索结果名称与设定作品名不完全一致");
      if (!titles.length) issues.push("PanSou 未提供资源名称");
      if (contradictoryUrls.has(shareUrl)) issues.push("同一分享的作品标题不一致");
      if (ambiguous) issues.push("搜索标题包含合集、多季或相互矛盾的信息");
      if (year !== undefined && (!years.size || years.size !== 1 || !years.has(year))) issues.push(years.size ? "候选年份与订阅不一致" : "候选缺少年份，无法确认同名作品");
      if (season !== undefined && (!seasons.size || seasons.size !== 1 || !seasons.has(season))) issues.push(seasons.size ? "候选季数与订阅不一致" : "候选缺少季数");
      if (season === undefined && seasons.size) issues.push("候选包含季数，订阅尚未指定季数");
      if (expected.edition && (editions.size !== 1 || !editions.has(expected.edition))) issues.push("候选版本地区缺失或与订阅不一致");
      if (editions.has("conflict") || editions.size > 1 || years.size > 1 || seasons.size > 1) issues.push("候选元数据存在冲突");
      if (year === undefined && season === undefined) issues.push("仅作品名称匹配，未指定年份或季数");
      const confidence = issues.length ? "candidate" : "strict";
      const candidate: SubscriptionSourceCandidate = {
        id: createHash("sha256").update(shareUrl).digest("hex").slice(0, 24),
        title, shareUrl, receiveCode: receiveCode(entry),
        source: sources.find(source => source.source)?.source ?? sources.find(source => source.plugin)?.plugin ?? sources.find(source => source.channel)?.channel ?? "PanSou",
        sources: preserveSearchHits ? sources : provenance.get(shareUrl) ?? sources,
        sourceFolderId: "0", sourceFolderName: "分享根目录", confidence,
        reason: issues.length ? `${[...new Set(issues)].join("；")}，请人工确认资源与目录` : "作品名称及已指定的年份、季数严格匹配；分享内容、健康状态与目录仍需人工确认",
      };
      if (preserveSearchHits) {
        const signature = JSON.stringify([shareUrl, titles, candidate.receiveCode, sources]);
        const occurrence = occurrences.get(signature) ?? 0;
        occurrences.set(signature, occurrence + 1);
        candidate.id = createHash("sha256").update(JSON.stringify([signature, occurrence, entryIndex])).digest("hex").slice(0, 24);
        manualCandidates.push(candidate);
        if (manualCandidates.length >= MAX_CANDIDATES) break;
        continue;
      }
      const previous = candidates.get(shareUrl);
      // Independent search hits for the same URL cannot turn contradictory metadata into strict evidence.
      if (previous) {
        const codeConflict = previous.receiveCode && candidate.receiveCode && previous.receiveCode !== candidate.receiveCode;
        if (!previous.receiveCode && candidate.receiveCode) previous.receiveCode = candidate.receiveCode;
        if (previous.confidence !== candidate.confidence || codeConflict) {
          previous.confidence = "candidate";
          previous.reason = "同一分享的搜索信息不一致，请人工确认资源、提取码与目录";
          if (codeConflict) previous.receiveCode = "";
        }
      } else candidates.set(shareUrl, candidate);
    }
    if (preserveSearchHits) return manualCandidates;
    return [...candidates.values()].map(candidate => ({ ...candidate, sources: provenance.get(candidate.shareUrl) ?? candidate.sources }))
      .sort((a, b) => Number(a.confidence !== "strict") - Number(b.confidence !== "strict") || a.shareUrl.localeCompare(b.shareUrl)).slice(0, MAX_CANDIDATES);
  }
}
