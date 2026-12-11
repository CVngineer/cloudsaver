import axios from "axios";
import { encodeWgJson } from "./QuarkWgCodec";

/** Private Quark BT boundary. Credentials, wire encoding, and task mapping stay here. */
export type QuarkOfflineErrorCode =
  | "INVALID_MAGNET"
  | "INVALID_PROBE_ENCODING"
  | "INVALID_SELECTION"
  | "INVALID_SUBMIT_REQUEST"
  | "INVALID_TASK_ID"
  | "ACCOUNT_REQUIRED"
  | "PARSING_NOT_FINISHED"
  | "UPSTREAM_REJECTED"
  | "INVALID_UPSTREAM_RESPONSE"
  | "UPSTREAM_UNAVAILABLE"
  | "SUBMIT_OUTCOME_UNKNOWN"
  | "CAPABILITY_UNVERIFIED";

export class QuarkOfflineError extends Error {
  readonly code: QuarkOfflineErrorCode;
  readonly providerErrorCode?: number;

  constructor(code: QuarkOfflineErrorCode, message: string, providerErrorCode?: number) {
    super(message);
    this.name = "QuarkOfflineError";
    this.code = code;
    if (typeof providerErrorCode === "number" && Number.isSafeInteger(providerErrorCode) && providerErrorCode !== 0) {
      this.providerErrorCode = providerErrorCode;
    }
  }
}

export interface NormalizedMagnet {
  readonly infoHash: string;
  /** Deliberately excludes arbitrary tracker URLs and other external addresses. */
  readonly canonicalUri: string;
  readonly displayName?: string;
}

function invalidMagnet(): never {
  throw new QuarkOfflineError("INVALID_MAGNET", "请输入包含唯一 BTIH 信息哈希的有效磁力链接");
}

function base32ToHex(input: string): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let value = 0;
  let bits = 0;
  let result = "";
  for (const char of input.toUpperCase()) {
    value = (value << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      result += ((value >>> bits) & 255).toString(16).padStart(2, "0");
      value &= (1 << bits) - 1;
    }
  }
  return result.toUpperCase();
}

/** Parse locally only: never resolves trackers, DHT, URLs, or the supplied hash. */
export function normalizeMagnet(input: string): NormalizedMagnet {
  if (typeof input !== "string" || input.length > 8192 ||
      /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(input)) invalidMagnet();
  const value = input.trim();
  if (!/^magnet:\?/i.test(value) || value.includes("#") || /%(?![0-9a-f]{2})/i.test(value)) invalidMagnet();
  const query = value.slice(value.indexOf("?") + 1);
  try {
    // URLSearchParams alone accepts malformed UTF-8 and percent escapes.
    decodeURIComponent(query.replace(/\+/g, " "));
  } catch {
    invalidMagnet();
  }
  const params = new URLSearchParams(query);
  const entries = Array.from(params.entries());
  if (entries.length > 64 || entries.some(([key, item]) =>
    /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(key + item))) invalidMagnet();
  const exactTopics = entries.filter(([key]) => key.toLowerCase() === "xt");
  if (exactTopics.length !== 1) invalidMagnet();
  const hash = /^urn:btih:([a-f0-9]{40}|[a-z2-7]{32})$/i.exec(exactTopics[0][1]);
  if (!hash) invalidMagnet();
  const infoHash = hash[1].length === 40 ? hash[1].toUpperCase() : base32ToHex(hash[1]);
  const names = entries.filter(([key]) => key.toLowerCase() === "dn");
  if (names.length > 1 || (names[0]?.[1].length ?? 0) > 512) invalidMagnet();
  const displayName = names[0]?.[1] || undefined;
  return Object.freeze({ infoHash, canonicalUri: `magnet:?xt=urn:btih:${infoHash}`, ...(displayName ? { displayName } : {}) });
}

export interface QuarkOfflineCapabilities {
  readonly readOnlyProbe: true;
  readonly parse: true;
  readonly selectFiles: true;
  readonly submit: true;
  readonly poll: true;
}

export interface QuarkOfflineFile {
  id: string;
  parentId: string | null;
  name: string;
  kind: "file" | "directory";
  size?: number;
}

export interface QuarkOfflinePreview {
  previewId: string;
  infoHash: string;
  files: QuarkOfflineFile[];
}

export interface QuarkOfflineParsedFile {
  readonly id: string;
  readonly parentId: null;
  readonly name: string;
  /** Canonical torrent-relative path, never a local filesystem path. */
  readonly path: string;
  readonly kind: "file";
  readonly size: number;
}

/** Internal adapter result. Services must exchange providerToken for an owned preview ID. */
export interface QuarkOfflineParsedResource {
  /** Intentionally non-enumerable: never serialize this provider credential to clients. */
  readonly providerToken: string;
  readonly finished: true;
  readonly title: string;
  readonly totalSize: number;
  readonly infoHash: string;
  readonly files: ReadonlyArray<QuarkOfflineParsedFile>;
}

/** Internal-only request. An owned preview ID must be resolved by the service first. */
export interface QuarkOfflineSubmitRequest {
  readonly providerToken: string;
  readonly selectedFileIds: readonly string[];
  readonly targetFolderId: string;
  readonly title?: string;
}

export interface QuarkOfflineTask {
  taskId: string;
  state: "queued" | "downloading" | "completed" | "failed" | "cancelled" | "unknown";
  /** Normalized percentage (the provider uses thousandths). */
  progress?: number;
  savedFileIds?: string[];
  providerErrorCode?: number;
}

export interface QuarkOfflinePort {
  getCapabilities(): QuarkOfflineCapabilities;
  parse(magnet: string): Promise<QuarkOfflineParsedResource>;
  submit(input: QuarkOfflineSubmitRequest): Promise<QuarkOfflineTask>;
  poll(taskId: string): Promise<QuarkOfflineTask>;
}

/** Small transport contract allows tests to assert credential and URL isolation. */
export interface QuarkOfflineHttpRequest {
  readonly method: "GET" | "POST";
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly timeout: number;
  readonly maxRedirects: 0;
  readonly maxContentLength: number;
  readonly maxBodyLength: number;
  readonly validateStatus: (status: number) => boolean;
  readonly data?: unknown;
  /** Prevent Axios from quoting an experimental encoded payload as a JSON string. */
  readonly transformRequest?: Array<(data: unknown) => unknown>;
}

export interface QuarkOfflineHttpResponse {
  status: number;
  data: unknown;
}

export interface QuarkOfflineTransport {
  request(config: QuarkOfflineHttpRequest): Promise<QuarkOfflineHttpResponse>;
}

export type QuarkOfflineProbeOutcome =
  | "confirmed" | "responded" | "authentication_failed" | "forbidden"
  | "not_found" | "method_not_allowed" | "rate_limited" | "rejected"
  | "unexpected_response" | "timeout" | "network_error";

export interface QuarkOfflineResponseSchema {
  rootType: string;
  hasData: boolean;
  dataType?: string;
  /** Names come exclusively from a local allowlist, never from response keys. */
  knownDataFields?: ReadonlyArray<{ name: string; type: string }>;
  listCount?: number;
  taskListCount?: number;
  fileListCount?: number;
  filesCount?: number;
  hasToken?: boolean;
  fileShape?: {
    sampledCount: number;
    fileNoTypes: string[];
    fileNameType: string;
    pathType: string;
    sizeType: string;
    leadingSlashCount: number;
    backslashCount: number;
    traversalCount: number;
    emptyPathCount: number;
    pathEndsWithNameCount: number;
    fileNoCommaCount: number;
  };
}

export interface QuarkOfflineProbeResult {
  endpoint: "account" | "config" | "offline-list" | "target-dir";
  evidence: "existing-cloudsaver-read" | "first-party-static-read" | "first-party-bundle" | "unverified-public-candidate";
  outcome: QuarkOfflineProbeOutcome;
  httpStatus?: number;
  apiStatus?: number;
  apiCode?: number;
  schema?: QuarkOfflineResponseSchema;
}

export interface QuarkOfflineProbeReport {
  account: QuarkOfflineProbeResult;
  config?: QuarkOfflineProbeResult;
  targetDir?: QuarkOfflineProbeResult;
  offlineList?: QuarkOfflineProbeResult;
  capabilities: QuarkOfflineCapabilities;
}

export type QuarkOfflineParseProbeEncoding = "json" | "experimental-wsg-13801";

export interface QuarkOfflineParseProbeResult {
  encoding: QuarkOfflineParseProbeEncoding;
  outcome: QuarkOfflineProbeOutcome;
  httpStatus?: number;
  apiStatus?: number;
  apiCode?: number;
  schema?: QuarkOfflineResponseSchema;
}

export interface QuarkOfflineParseProbeReport {
  account: QuarkOfflineProbeResult;
  parse?: QuarkOfflineParseProbeResult;
}

const CAPABILITIES: QuarkOfflineCapabilities = Object.freeze({
  readOnlyProbe: true, parse: true, selectFiles: true, submit: true, poll: true,
});

export function getQuarkOfflineCapabilities(): QuarkOfflineCapabilities { return CAPABILITIES; }

const ENDPOINTS = Object.freeze({
  account: {
    url: "https://drive-h.quark.cn/1/clouddrive/file/sort?pr=ucpro&fr=pc&uc_param_str=&pdir_fid=0&_page=1&_size=1&_fetch_total=0",
    evidence: "existing-cloudsaver-read" as const,
  },
  config: {
    url: "https://drive-pc.quark.cn/1/clouddrive/config?pr=ucpro&fr=pc&uc_param_str=",
    evidence: "first-party-static-read" as const,
  },
  "target-dir": {
    url: "https://drive-pc.quark.cn/1/clouddrive/offline/download/target_dir?pr=ucpro&fr=pc&uc_param_str=",
    evidence: "first-party-bundle" as const,
  },
  "offline-list": {
    url: "https://drive-pc.quark.cn/1/clouddrive/task/current/list?pr=ucpro&fr=pc&uc_param_str=&_size=1&task_type=5%2C6&status=0%2C1%2C3",
    evidence: "first-party-bundle" as const,
  },
});

const PARSE_URL = "https://drive-pc.quark.cn/1/clouddrive/offline/download/parse?api_ver=2&pr=ucpro&fr=pc&sys=win32&uc_param_str=";
const SUBMIT_URL = "https://drive-pc.quark.cn/1/clouddrive/offline/download/submit?pr=ucpro&fr=pc&sys=win32&uc_param_str=";
const TASK_LIST_URL = "https://drive-pc.quark.cn/1/clouddrive/task/current/list?pr=ucpro&fr=pc&sys=win32&uc_param_str=";
const PC_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) quark-cloud-drive/3.24.0 Chrome/112.0.5615.165 Electron/24.1.3.8 Safari/537.36 Channel/pckk_other_ch";
const TASK_PAGE_SIZE = 100;
const MAX_TASK_PAGES = 5;

/**
 * Kept as a diagnostic label for backwards-compatible CLI reports.
 * The framing was verified for the parse request on 2026-11-14; it does not
 * establish that other private endpoints accept the same protocol.
 */
function experimentalWsg13801(payload: unknown): string {
  return encodeWgJson(payload);
}

function parsePayload(canonicalUri: string) {
  return {
    url: canonicalUri, parse_mode: 0, cookie: "", entry: "download",
    req_info: { method: "", body: "", is_multipart: false },
    conflict_mode: 4, auto_download: false,
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function kind(value: unknown): string {
  return value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function invalidProvider(): never {
  throw new QuarkOfflineError("INVALID_UPSTREAM_RESPONSE", "夸克解析结果格式异常，请稍后重试");
}

function text(value: unknown, maximum: number, allowEmpty = false): value is string {
  return typeof value === "string" && value.length <= maximum && (allowEmpty || value.trim().length > 0) &&
    !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value);
}

/** A single leading slash is the provider's torrent-root marker, not a host path. */
function relativeTorrentPath(value: unknown, allowEmpty = false): string {
  if (!text(value, 4096, allowEmpty) || value.includes("\\") || value.startsWith("//")) return invalidProvider();
  const path = value.startsWith("/") ? value.slice(1) : value;
  if (/^[a-z]:/i.test(path) || path.includes("://")) return invalidProvider();
  const trimmed = path.endsWith("/") ? path.slice(0, -1) : path;
  if (!trimmed) return allowEmpty ? "" : invalidProvider();
  const parts = trimmed.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return invalidProvider();
  return parts.join("/");
}

function nonNegativeSize(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parsedResource(body: unknown, infoHash: string): QuarkOfflineParsedResource {
  if (!record(body) || !record(body.data)) return invalidProvider();
  const data = body.data;
  if (typeof data.finished !== "boolean") return invalidProvider();
  if (!data.finished) throw new QuarkOfflineError("PARSING_NOT_FINISHED", "夸克仍在解析此磁力资源，请稍后重试");
  if (!text(data.token, 16384) || !text(data.title, 1024) || !nonNegativeSize(data.total_size) ||
      !Array.isArray(data.files) || data.files.length < 1 || data.files.length > 10000) return invalidProvider();
  const ids = new Set<string>();
  const paths = new Set<string>();
  const files: QuarkOfflineParsedFile[] = [];
  for (const item of data.files) {
    if (!record(item)) return invalidProvider();
    // Official UI represents aggregate directory nodes as comma-joined file numbers.
    if (typeof item.file_no === "string" && /^\d+(?:,\d+)+$/.test(item.file_no)) continue;
    const id = typeof item.file_no === "number" && Number.isSafeInteger(item.file_no) && item.file_no >= 0
      ? String(item.file_no) : typeof item.file_no === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(item.file_no) ? item.file_no : undefined;
    if (!id || ids.has(id) || !nonNegativeSize(item.size)) return invalidProvider();
    const namedPath = relativeTorrentPath(item.file_name);
    const nameParts = namedPath.split("/");
    const name = nameParts[nameParts.length - 1];
    const providedPath = relativeTorrentPath(item.path, true);
    // Empty means a root file. A directory-only path is completed with its leaf name.
    const path = providedPath ? providedPath === name || providedPath.endsWith("/" + name)
      ? providedPath : providedPath + "/" + name : namedPath;
    if (path.length > 4096 || paths.has(path)) return invalidProvider();
    ids.add(id); paths.add(path);
    files.push(Object.freeze({ id, parentId: null, name, path, kind: "file", size: item.size }));
  }
  if (!files.length) return invalidProvider();
  const result = { finished: true, title: data.title, totalSize: data.total_size, infoHash, files: Object.freeze(files) } as QuarkOfflineParsedResource;
  Object.defineProperty(result, "providerToken", { value: data.token, enumerable: false, writable: false, configurable: false });
  return Object.freeze(result);
}

function validId(value: unknown, allowZero = true): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value) && (allowZero || value !== "0");
}

function providerId(value: unknown): string | undefined {
  if (validId(value, false)) return value;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? String(value) : undefined;
}

function submitPayload(input: QuarkOfflineSubmitRequest) {
  if (!record(input) || !text(input.providerToken, 16384) || !validId(input.targetFolderId) ||
      (input.title !== undefined && !text(input.title, 1024))) {
    throw new QuarkOfflineError("INVALID_SUBMIT_REQUEST", "离线转存参数无效，请重新解析资源并选择目标目录");
  }
  const ids = input.selectedFileIds;
  if (!Array.isArray(ids) || !ids.length || ids.length > 10000 || [...ids].some((id) => !validId(id)) ||
      new Set(ids).size !== ids.length) {
    throw new QuarkOfflineError("INVALID_SELECTION", "请选择解析结果中的有效文件，不支持重复文件或目录聚合编号");
  }
  return {
    token: input.providerToken, entry: "download", parse_mode: 0,
    pdir_fid: input.targetFolderId, auto_select: false, selected_files: [...ids],
    ...(input.title !== undefined ? { title: input.title } : {}),
  };
}

/** Use the first-party getSaveFid order; pdir_fid is only a parent, never a result. */
function savedResultIds(data: Record<string, unknown>): string[] | undefined {
  const candidates = [data.fid, data.dir_fid, record(data.play_info) ? data.play_info.fid : undefined,
    record(data.file_info) ? data.file_info.fid : undefined];
  for (const candidate of candidates) {
    const fid = providerId(candidate);
    if (fid) return [fid];
  }
  return undefined;
}

function taskProgress(value: unknown): number | undefined {
  const progress = finiteNumber(value);
  return progress === undefined ? undefined : Math.max(0, Math.min(100, Math.round(progress) / 10));
}

function taskState(status: unknown): QuarkOfflineTask["state"] {
  switch (status) {
    case 0: return "queued";
    case 1: return "downloading";
    case 2: return "completed";
    case 3: return "failed";
    case 4: return "cancelled";
    default: return "unknown";
  }
}

function taskResult(taskId: string, data: Record<string, unknown>, state = taskState(data.status)): QuarkOfflineTask {
  const progress = state === "completed" ? 100 : taskProgress(data.progress);
  const savedFileIds = state === "completed" ? savedResultIds(data) : undefined;
  const providerErrorCode = finiteNumber(data.error_code);
  return {
    taskId, state, ...(progress !== undefined ? { progress } : {}),
    ...(savedFileIds ? { savedFileIds } : {}),
    ...(providerErrorCode !== undefined && Number.isSafeInteger(providerErrorCode) && providerErrorCode !== 0
      ? { providerErrorCode } : {}),
  };
}

function submitOutcomeUnknown(): never {
  throw new QuarkOfflineError("SUBMIT_OUTCOME_UNKNOWN", "夸克提交结果暂不确定，请先检查云端任务，避免重复提交");
}

interface TaskListCursor { taskId: string; time: string; }

function taskListCursor(body: Record<string, unknown>): TaskListCursor | undefined {
  if (!record(body.metadata)) return undefined;
  const id = providerId(body.metadata.filter_end_task_id);
  const value = body.metadata.filter_end_time;
  const time = typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? String(value)
    : typeof value === "string" && /^\d{1,20}$/.test(value) ? value : undefined;
  return id && time !== undefined ? { taskId: id, time } : undefined;
}

function schemaOf(body: unknown): QuarkOfflineResponseSchema {
  const schema: QuarkOfflineResponseSchema = { rootType: kind(body), hasData: record(body) && Object.prototype.hasOwnProperty.call(body, "data") };
  if (!record(body) || !schema.hasData) return schema;
  schema.dataType = kind(body.data);
  if (!record(body.data)) return schema;
  const data = body.data;
  const fields = ["list", "task_list", "total", "count", "pagination", "task_id", "status", "state", "progress", "finished_at", "config"];
  schema.knownDataFields = fields.filter((name) => Object.prototype.hasOwnProperty.call(data, name)).map((name) => ({ name, type: kind(data[name]) }));
  if (Array.isArray(data.list)) schema.listCount = data.list.length;
  if (Array.isArray(data.task_list)) schema.taskListCount = data.task_list.length;
  return schema;
}

function parseSchemaOf(body: unknown): QuarkOfflineResponseSchema {
  const schema = schemaOf(body);
  if (!record(body) || !record(body.data)) return schema;
  const data = body.data;
  const fields = ["finished", "token", "title", "total_size", "files", "file_info", "file_list", "list"];
  schema.knownDataFields = fields.filter((name) => Object.prototype.hasOwnProperty.call(data, name)).map((name) => ({ name, type: kind(data[name]) }));
  schema.hasToken = typeof data.token === "string" && data.token.length > 0;
  if (Array.isArray(data.file_list)) schema.fileListCount = data.file_list.length;
  if (Array.isArray(data.files)) {
    schema.filesCount = data.files.length;
    const files = data.files.slice(0, 10000);
    const types = (field: string): string[] => Array.from(new Set(files.map((file) => kind(record(file) ? file[field] : undefined)))).sort();
    const singleType = (field: string): string => { const values = types(field); return values.length === 1 ? values[0] : values.length ? "mixed" : "none"; };
    const paths = files.map((file) => record(file) && typeof file.path === "string" ? file.path : undefined);
    schema.fileShape = {
      sampledCount: files.length, fileNoTypes: types("file_no"),
      fileNameType: singleType("file_name"), pathType: singleType("path"), sizeType: singleType("size"),
      leadingSlashCount: paths.filter((path) => path?.startsWith("/")).length,
      backslashCount: paths.filter((path) => path?.includes("\\")).length,
      traversalCount: paths.filter((path) => path?.split(/[\\/]/).includes("..")).length,
      emptyPathCount: paths.filter((path) => path === "").length,
      pathEndsWithNameCount: files.filter((file) => record(file) && typeof file.path === "string" && typeof file.file_name === "string" && (file.path === file.file_name || file.path.endsWith("/" + file.file_name))).length,
      fileNoCommaCount: files.filter((file) => record(file) && typeof file.file_no === "string" && file.file_no.includes(",")).length,
    };
  }
  return schema;
}

/** One instance belongs to one resolved account. It has no credential setter. */
export class QuarkOfflineAdapter implements QuarkOfflinePort {
  #cookie: string;
  #transport: QuarkOfflineTransport;

  constructor(options: { cookie: string; transport?: QuarkOfflineTransport }) {
    if (typeof options.cookie !== "string" || !options.cookie.trim() || /[\u0000-\u001f\u007f]/.test(options.cookie)) {
      throw new QuarkOfflineError("ACCOUNT_REQUIRED", "请先配置有效的夸克账号 Cookie");
    }
    this.#cookie = options.cookie.trim();
    this.#transport = options.transport ?? { request: (request) => axios.request(request) };
  }

  getCapabilities(): QuarkOfflineCapabilities { return CAPABILITIES; }

  async parse(magnet: string): Promise<QuarkOfflineParsedResource> {
    const normalized = normalizeMagnet(magnet);
    let response: QuarkOfflineHttpResponse;
    try {
      response = await this.#transport.request({
        method: "POST", url: PARSE_URL,
        headers: {
          Cookie: this.#cookie, Accept: "application/json", Referer: "https://pan.quark.cn/",
          "Content-Type": "application/json", "X-U-Content-Encoding": "wg",
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) quark-cloud-drive/3.24.0 Chrome/112.0.5615.165 Electron/24.1.3.8 Safari/537.36 Channel/pckk_other_ch",
        },
        data: encodeWgJson(parsePayload(normalized.canonicalUri)),
        transformRequest: [(data: unknown) => data],
        timeout: 30000, maxRedirects: 0, maxContentLength: 8 * 1024 * 1024, maxBodyLength: 32768, validateStatus: () => true,
      });
    } catch {
      // Axios embeds the Cookie and encoded body; no cause, config, or raw message.
      throw new QuarkOfflineError("UPSTREAM_UNAVAILABLE", "暂时无法连接夸克解析服务，请稍后重试");
    }
    if (response.status !== 200 || !record(response.data) || response.data.status !== 200 || response.data.code !== 0) {
      throw new QuarkOfflineError("UPSTREAM_REJECTED", "夸克未接受此次解析请求，请检查账号状态后重试");
    }
    return parsedResource(response.data, normalized.infoHash);
  }

  async submit(input: QuarkOfflineSubmitRequest): Promise<QuarkOfflineTask> {
    // Take a snapshot before dispatch. The wire body contains only explicit leaf IDs.
    const data = encodeWgJson(submitPayload(input));
    let response: QuarkOfflineHttpResponse;
    try {
      // Deliberately one attempt: a lost response must never duplicate a cloud task.
      response = await this.#transport.request({
        method: "POST", url: SUBMIT_URL,
        headers: {
          Cookie: this.#cookie, Accept: "application/json", Referer: "https://pan.quark.cn/",
          "Content-Type": "application/json", "X-U-Content-Encoding": "wg", "User-Agent": PC_USER_AGENT,
        },
        data, transformRequest: [(value: unknown) => value], timeout: 30000, maxRedirects: 0,
        maxContentLength: 1024 * 1024, maxBodyLength: 2 * 1024 * 1024, validateStatus: () => true,
      });
    } catch {
      // Never expose Axios config/cause; even a timeout can follow successful acceptance.
      return submitOutcomeUnknown();
    }
    const body = response.data;
    // A gateway/server failure can occur after acceptance, so keep that outcome uncertain.
    if (response.status >= 500) return submitOutcomeUnknown();
    const apiCode = record(body) ? finiteNumber(body.code) : undefined;
    const apiStatus = record(body) ? finiteNumber(body.status) : undefined;
    if ((response.status >= 400 && response.status < 500) ||
        (apiCode !== undefined && apiCode !== 0) || (apiStatus !== undefined && apiStatus !== 200)) {
      throw new QuarkOfflineError("UPSTREAM_REJECTED", "夸克未接受此次离线转存，请检查账号额度和资源状态", apiCode);
    }
    if (response.status !== 200 || !record(body) || body.status !== 200 || body.code !== 0 || !record(body.data)) {
      return submitOutcomeUnknown();
    }
    const taskId = providerId(body.data.task_id);
    if (!taskId) return submitOutcomeUnknown();
    const status = body.data.status;
    const state = taskState(status);
    // A progress bar, task ID, or parent FID alone is not evidence of a finished save.
    const immediate = body.data.finished === true && savedResultIds(body.data) &&
      (status === undefined || status === 0 || status === 1 || status === 2);
    return taskResult(taskId, body.data, immediate ? "completed"
      : (status === undefined || state === "completed" ? "queued" : state));
  }

  async poll(taskId: string): Promise<QuarkOfflineTask> {
    if (!validId(taskId, false)) throw new QuarkOfflineError("INVALID_TASK_ID", "离线任务编号无效");
    // The official cloud panel separates active/failed records from completed records.
    for (const status of ["0,1,3", "2"]) {
      let cursor: TaskListCursor | undefined;
      let size = TASK_PAGE_SIZE;
      const seenCursors = new Set<string>();
      for (let page = 0; page < MAX_TASK_PAGES; page++) {
        const url = new URL(TASK_LIST_URL);
        url.searchParams.set("_size", String(size));
        url.searchParams.set("task_type", "5,6");
        url.searchParams.set("status", status);
        if (cursor) {
          url.searchParams.set("filter_end_task_id", cursor.taskId);
          url.searchParams.set("filter_end_time", cursor.time);
        }
        let response: QuarkOfflineHttpResponse;
        try {
          response = await this.#transport.request({
            method: "GET", url: url.toString(),
            headers: { Cookie: this.#cookie, Accept: "application/json", Referer: "https://pan.quark.cn/", "User-Agent": PC_USER_AGENT },
            timeout: 15000, maxRedirects: 0, maxContentLength: 4 * 1024 * 1024, maxBodyLength: 0, validateStatus: () => true,
          });
        } catch {
          throw new QuarkOfflineError("UPSTREAM_UNAVAILABLE", "暂时无法查询夸克云端任务，请稍后重试");
        }
        const body = response.data;
        if (response.status !== 200 || !record(body) || body.status !== 200 || body.code !== 0) {
          throw new QuarkOfflineError("UPSTREAM_REJECTED", "夸克未接受任务查询，请检查账号状态后重试", record(body) ? finiteNumber(body.code) : undefined);
        }
        if (!record(body.data) || !Array.isArray(body.data.list) || body.data.list.length > 10000) {
          throw new QuarkOfflineError("INVALID_UPSTREAM_RESPONSE", "夸克云端任务列表格式异常，请稍后重试");
        }
        const list: unknown[] = body.data.list;
        const item = list.find((entry) => record(entry) && providerId(entry.task_id) === taskId);
        if (record(item)) return taskResult(taskId, item);
        if (!list.length) break;
        const next = taskListCursor(body);
        if (next) {
          const key = next.taskId + ":" + next.time;
          if (seenCursors.has(key)) break;
          seenCursors.add(key);
          cursor = next; size = TASK_PAGE_SIZE;
        } else {
          if (cursor || list.length < size) break;
          // Mirrors official UI pagination when no usable cursor is supplied.
          size += TASK_PAGE_SIZE;
        }
      }
    }
    // Disappeared records, a bounded scan, and deleted tasks cannot prove completion.
    return { taskId, state: "unknown" };
  }

  /** No writes, retries, arbitrary paths, filenames, response messages, or raw errors. */
  async probeReadOnly(): Promise<QuarkOfflineProbeReport> {
    const account = await this.probe("account");
    const report: QuarkOfflineProbeReport = { account, capabilities: CAPABILITIES };
    // A public config response is never evidence that this Cookie is authenticated.
    if (account.outcome !== "confirmed") return report;
    report.config = await this.probe("config");
    report.targetDir = await this.probe("target-dir");
    report.offlineList = await this.probe("offline-list");
    return report;
  }

  /**
   * Explicit diagnostic only: one authenticated parse request with auto_download:false.
   * Never called by parse(); never calls a save/submit endpoint, and never retries.
   * Neither a JSON response nor the experimental codec enables production capabilities.
   */
  async probeParseCompatibility(
    magnet: string, encoding: QuarkOfflineParseProbeEncoding = "json"
  ): Promise<QuarkOfflineParseProbeReport> {
    const normalized = normalizeMagnet(magnet);
    if (encoding !== "json" && encoding !== "experimental-wsg-13801") {
      throw new QuarkOfflineError("INVALID_PROBE_ENCODING", "不支持此解析诊断编码");
    }
    const account = await this.probe("account");
    const report: QuarkOfflineParseProbeReport = { account };
    if (account.outcome !== "confirmed") return report;
    const result: QuarkOfflineParseProbeResult = { encoding, outcome: "network_error" };
    report.parse = result;
    try {
      const payload = parsePayload(normalized.canonicalUri);
      const experimental = encoding === "experimental-wsg-13801";
      const response = await this.#transport.request({
        method: "POST", url: PARSE_URL,
        headers: {
          Cookie: this.#cookie, Accept: "application/json", Referer: "https://pan.quark.cn/",
          "Content-Type": "application/json",
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) quark-cloud-drive/3.24.0 Chrome/112.0.5615.165 Electron/24.1.3.8 Safari/537.36 Channel/pckk_other_ch",
          ...(experimental ? { "X-U-Content-Encoding": "wg" } : {}),
        },
        data: experimental ? experimentalWsg13801(payload) : payload,
        ...(experimental ? { transformRequest: [(data: unknown) => data] } : {}),
        timeout: 30000, maxRedirects: 0, maxContentLength: 1024 * 1024, maxBodyLength: 32768, validateStatus: () => true,
      });
      result.httpStatus = finiteNumber(response.status);
      const body = response.data;
      if (record(body)) {
        result.apiStatus = finiteNumber(body.status);
        result.apiCode = finiteNumber(body.code);
      }
      // Business/protocol codes can also arrive with HTTP 400/403; retain numbers only.
      result.schema = parseSchemaOf(body);
      if (response.status === 401) result.outcome = "authentication_failed";
      else if (response.status === 403) result.outcome = "forbidden";
      else if (response.status === 404) result.outcome = "not_found";
      else if (response.status === 405) result.outcome = "method_not_allowed";
      else if (response.status === 429) result.outcome = "rate_limited";
      else if (response.status !== 200) result.outcome = "rejected";
      else {
        if (!record(body)) result.outcome = "unexpected_response";
        else if ((result.apiStatus !== undefined && result.apiStatus !== 200) || (result.apiCode !== undefined && result.apiCode !== 0)) result.outcome = "rejected";
        else result.outcome = "responded";
      }
    } catch (error) {
      const code = record(error) ? error.code : undefined;
      result.outcome = code === "ECONNABORTED" || code === "ETIMEDOUT" ? "timeout" : "network_error";
    }
    return report;
  }

  private async probe(endpoint: keyof typeof ENDPOINTS): Promise<QuarkOfflineProbeResult> {
    const spec = ENDPOINTS[endpoint];
    const result: QuarkOfflineProbeResult = { endpoint, evidence: spec.evidence, outcome: "network_error" };
    try {
      const url = new URL(spec.url);
      // Defense in depth if a future protocol profile is edited or extended.
      if (url.protocol !== "https:" || !["drive-h.quark.cn", "drive-pc.quark.cn"].includes(url.hostname) || url.port || url.username || url.password) return result;
      const response = await this.#transport.request({
        method: "GET", url: spec.url,
        headers: {
          Cookie: this.#cookie, Accept: "application/json", Referer: "https://pan.quark.cn/",
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) quark-cloud-drive/3.14.2 Chrome/112.0.5615.165 Electron/24.1.3.8 Safari/537.36 Channel/pckk_other_ch",
        },
        timeout: 15000, maxRedirects: 0, maxContentLength: 1024 * 1024, maxBodyLength: 0, validateStatus: () => true,
      });
      result.httpStatus = finiteNumber(response.status);
      if (response.status === 401) result.outcome = "authentication_failed";
      else if (response.status === 403) result.outcome = "forbidden";
      else if (response.status === 404) result.outcome = "not_found";
      else if (response.status === 405) result.outcome = "method_not_allowed";
      else if (response.status === 429) result.outcome = "rate_limited";
      else if (response.status !== 200) result.outcome = "rejected";
      else {
        const body = response.data;
        if (record(body)) {
          result.apiStatus = finiteNumber(body.status);
          result.apiCode = finiteNumber(body.code);
        }
        result.schema = schemaOf(body);
        if (endpoint === "account") {
          result.outcome = record(body) && body.status === 200 && record(body.data) && Array.isArray(body.data.list)
            ? "confirmed" : "unexpected_response";
        } else if (!record(body)) result.outcome = "unexpected_response";
        else if ((result.apiStatus !== undefined && result.apiStatus !== 200) || (result.apiCode !== undefined && result.apiCode !== 0)) result.outcome = "rejected";
        else result.outcome = "responded";
      }
    } catch (error) {
      // Axios errors embed Cookie in config; never attach or rethrow them.
      const code = record(error) ? error.code : undefined;
      result.outcome = code === "ECONNABORTED" || code === "ETIMEDOUT" ? "timeout" : "network_error";
    }
    return result;
  }
}
