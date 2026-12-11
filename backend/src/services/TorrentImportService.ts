import { createHash } from "node:crypto";

export const MAX_TORRENT_BYTES = 4 * 1024 * 1024;
const MAX_DEPTH = 32;
const MAX_NODES = 50000;
const MAX_FILES = 10000;
const errors = {
  TORRENT_REQUIRED: [400, "请选择一个有效的 .torrent 种子文件"],
  TORRENT_EXTENSION_REQUIRED: [400, "只允许导入 .torrent 文件，请勿上传脚本或其他文件"],
  TORRENT_TOO_LARGE: [413, "种子文件不能超过 4 MiB，请选择较小的 .torrent 文件"],
  TORRENT_INVALID: [400, "种子文件内容无效、损坏或包含不安全路径，请重新选择有效的 .torrent 文件"],
  TORRENT_LIMIT_EXCEEDED: [400, "种子文件结构过于复杂，最多支持 10000 个文件"],
  TORRENT_V2_UNSUPPORTED: [422, "暂不支持纯 BitTorrent v2 种子，请使用 v1 或含 v1 信息的混合种子"],
  TORRENT_VERSION_UNSUPPORTED: [422, "此种子版本暂不支持，请使用 BitTorrent v1 或兼容混合种子"],
  TORRENT_UNSUPPORTED_TYPE: [415, "请通过种子文件入口上传 .torrent 文件"],
  TORRENT_UNSUPPORTED_ENCODING: [415, "种子文件上传不接受压缩编码，请直接上传原始 .torrent 文件"],
  TORRENT_IMPORT_FAILED: [500, "种子文件暂时无法读取，请稍后重试"],
} as const;
export type TorrentImportErrorCode = keyof typeof errors;

export class TorrentImportError extends Error {
  readonly httpStatus: number;
  constructor(readonly code: TorrentImportErrorCode) {
    super(errors[code][1]);
    this.name = "TorrentImportError";
    this.httpStatus = errors[code][0];
  }
}

type BValue = Buffer | number | BValue[] | Map<string, BValue>;
const invalid = (): never => { throw new TorrentImportError("TORRENT_INVALID"); };
const complexity = (): never => { throw new TorrentImportError("TORRENT_LIMIT_EXCEEDED"); };

/** Bounded reader. Byte strings remain inert buffers and are never evaluated. */
class BencodeReader {
  private offset = 0;
  private nodes = 0;
  infoSpan?: readonly [number, number];
  constructor(private readonly input: Buffer) {}

  parse(): Map<string, BValue> {
    const value = this.read(0);
    if (!(value instanceof Map) || this.offset !== this.input.length || !this.infoSpan) return invalid();
    return value;
  }

  private read(depth: number): BValue {
    if (depth > MAX_DEPTH || ++this.nodes > MAX_NODES) complexity();
    const token = this.input[this.offset];
    if (token >= 48 && token <= 57) return this.bytes();
    if (token === 105) {
      const end = this.input.indexOf(101, ++this.offset);
      if (end < 0 || end - this.offset > 17) invalid();
      const text = this.input.toString("latin1", this.offset, end);
      if (!/^(?:0|-?[1-9][0-9]*)$/.test(text)) invalid();
      const value = Number(text);
      if (!Number.isSafeInteger(value)) invalid();
      this.offset = end + 1;
      return value;
    }
    if (token === 108) {
      this.offset++;
      const list: BValue[] = [];
      while (this.input[this.offset] !== 101) list.push(this.read(depth + 1));
      this.offset++;
      return list;
    }
    if (token === 100) {
      this.offset++;
      const dictionary = new Map<string, BValue>();
      let previous: Buffer | undefined;
      while (this.input[this.offset] !== 101) {
        if (++this.nodes > MAX_NODES) complexity();
        const key = this.bytes();
        // Canonical ordering also rejects duplicate keys, including duplicate info.
        if (previous && Buffer.compare(previous, key) >= 0) invalid();
        previous = key;
        const start = this.offset;
        const value = this.read(depth + 1);
        const name = key.toString("latin1");
        dictionary.set(name, value);
        if (depth === 0 && name === "info") this.infoSpan = [start, this.offset];
      }
      this.offset++;
      return dictionary;
    }
    return invalid();
  }

  private bytes(): Buffer {
    const separator = this.input.indexOf(58, this.offset);
    if (separator < 0 || separator - this.offset > 10) invalid();
    const text = this.input.toString("latin1", this.offset, separator);
    if (!/^(?:0|[1-9][0-9]*)$/.test(text)) invalid();
    const length = Number(text);
    const start = separator + 1;
    if (!Number.isSafeInteger(length) || length > MAX_TORRENT_BYTES || length > this.input.length - start) invalid();
    this.offset = start + length;
    return this.input.subarray(start, this.offset);
  }
}

function text(value: BValue | undefined): string {
  if (!Buffer.isBuffer(value) || !value.length || value.length > 1024) return invalid();
  const decoded = value.toString("utf8");
  if (!Buffer.from(decoded, "utf8").equals(value)) return invalid();
  if (decoded === "." || decoded === ".." || /[\x00-\x1f\x7f/\\:]/.test(decoded)) return invalid();
  return decoded;
}
function size(value: BValue | undefined): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return invalid();
  return value;
}

export interface ImportedTorrent { magnet: string; name: string; fileCount: number; totalSize: number; }

/** No filesystem, network, tracker requests, extraction, or executable loading. */
export function importTorrent(buffer: unknown, encodedFilename: unknown): ImportedTorrent {
  if (typeof encodedFilename !== "string" || encodedFilename.length > 3072) throw new TorrentImportError("TORRENT_EXTENSION_REQUIRED");
  let filename: string;
  try { filename = decodeURIComponent(encodedFilename); } catch { throw new TorrentImportError("TORRENT_EXTENSION_REQUIRED"); }
  if (!/\.torrent$/i.test(filename) || /[\x00-\x1f\x7f/\\:]/.test(filename)) throw new TorrentImportError("TORRENT_EXTENSION_REQUIRED");
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new TorrentImportError("TORRENT_REQUIRED");
  if (buffer.length > MAX_TORRENT_BYTES) throw new TorrentImportError("TORRENT_TOO_LARGE");
  const reader = new BencodeReader(buffer);
  const root = reader.parse();
  const info = root.get("info");
  if (!(info instanceof Map)) return invalid();
  const metaVersion = info.get("meta version");
  if (metaVersion !== undefined && metaVersion !== 2) throw new TorrentImportError("TORRENT_VERSION_UNSUPPORTED");
  const pieces = info.get("pieces");
  if (metaVersion === 2 && pieces === undefined) throw new TorrentImportError("TORRENT_V2_UNSUPPORTED");
  if (!Buffer.isBuffer(pieces) || pieces.length % 20 !== 0) return invalid();
  const pieceLength = size(info.get("piece length"));
  if (!pieceLength || pieceLength > 2 ** 31) return invalid();
  const name = text(info.get("name.utf-8") ?? info.get("name"));
  // Validate original path fields too; UTF-8 alternatives must not hide traversal.
  text(info.get("name"));
  const files = info.get("files");
  let fileCount = 1;
  let totalSize = 0;
  if (files !== undefined) {
    if (info.has("length") || !Array.isArray(files) || !files.length) return invalid();
    if (files.length > MAX_FILES) return complexity();
    fileCount = files.length;
    const paths: string[] = [];
    for (const file of files) {
      if (!(file instanceof Map) || file.has("symlink path")) return invalid();
      const attr = file.get("attr");
      if (Buffer.isBuffer(attr) && attr.toString("ascii").includes("l")) return invalid();
      totalSize += size(file.get("length"));
      if (!Number.isSafeInteger(totalSize)) return invalid();
      const path = file.get("path");
      if (!Array.isArray(path) || !path.length || path.length > 128) return invalid();
      const originalPath = path.map(text).join("/");
      const utf8Path = file.get("path.utf-8");
      if (utf8Path !== undefined && (!Array.isArray(utf8Path) || utf8Path.length !== path.length)) return invalid();
      const safePath = utf8Path === undefined ? originalPath : (utf8Path as BValue[]).map(text).join("/");
      if (Buffer.byteLength(originalPath) > 4096 || Buffer.byteLength(safePath) > 4096) return invalid();
      paths.push(safePath.normalize("NFC"));
    }
    const uniquePaths = new Set(paths);
    if (uniquePaths.size !== paths.length) return invalid();
    // A sibling such as a-other can sort between a and a/nested, so compare every ancestor.
    for (const path of paths) {
      let separator = path.indexOf("/");
      while (separator >= 0) {
        if (uniquePaths.has(path.slice(0, separator))) return invalid();
        separator = path.indexOf("/", separator + 1);
      }
    }
  } else {
    totalSize = size(info.get("length"));
  }
  if (!totalSize || pieces.length / 20 !== Math.ceil(totalSize / pieceLength)) return invalid();
  const [start, end] = reader.infoSpan!;
  const infoHash = createHash("sha1").update(buffer.subarray(start, end)).digest("hex");
  return { magnet: `magnet:?xt=urn:btih:${infoHash}`, name, fileCount, totalSize };
}
