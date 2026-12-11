import UserSetting from "../models/UserSetting";
import GlobalSetting from "../models/GlobalSetting";
import { decryptSecret } from "../utils/secret";
import { randomUUID } from "node:crypto";
import {
  getQuarkOfflineCapabilities,
  normalizeMagnet,
  QuarkOfflineAdapter,
  QuarkOfflineError,
} from "./quark/QuarkOfflineAdapter";
import type { QuarkOfflineParsedFile, QuarkOfflineParsedResource } from "./quark/QuarkOfflineAdapter";

export type QuarkOfflineServiceErrorCode = "AUTH_REQUIRED" | "ACCOUNT_UNAVAILABLE" | "OFFLINE_SERVICE_ERROR" | "PREVIEW_UNAVAILABLE";

const PREVIEW_TTL_MS = 10 * 60 * 1000;
const PREVIEWS_PER_USER = 5;
const PREVIEWS_TOTAL = 100;

export interface QuarkOfflineClientPreview {
  readonly previewId: string;
  readonly infoHash: string;
  readonly title: string;
  readonly totalSize: number;
  readonly files: ReadonlyArray<Readonly<QuarkOfflineParsedFile>>;
  readonly expiresAt: string;
}

/** Backend-only context for a future submission flow; token is non-enumerable. */
export interface QuarkOfflinePreviewContext extends QuarkOfflineClientPreview {
  readonly providerToken: string;
}

interface StoredPreview {
  readonly userId: string;
  readonly expiresAtMs: number;
  readonly context: QuarkOfflinePreviewContext;
}

export class QuarkOfflineServiceError extends Error {
  constructor(readonly code: QuarkOfflineServiceErrorCode) {
    // Do not retain the database, decryption, or HTTP error as a cause.
    super(code);
    this.name = "QuarkOfflineServiceError";
  }
}

/** Resolves credentials per authenticated request; no shared mutable account. */
export class QuarkOfflineService {
  #previews = new Map<string, StoredPreview>();
  #now: () => number;

  constructor(options: { now?: () => number } = {}) {
    this.#now = options.now ?? Date.now;
  }

  async getCapabilities(userId: string | undefined) {
    const credential = await this.credentialForUser(userId);
    return { ...getQuarkOfflineCapabilities(), cookieConfigured: Boolean(credential) };
  }

  async createForUser(userId: string | undefined): Promise<QuarkOfflineAdapter> {
    const credential = await this.credentialForUser(userId);
    if (!credential) throw new QuarkOfflineError("ACCOUNT_REQUIRED", "请先配置有效的夸克账号 Cookie");
    let cookie: string;
    try {
      cookie = decryptSecret(credential);
    } catch {
      throw new QuarkOfflineServiceError("ACCOUNT_UNAVAILABLE");
    }
    return new QuarkOfflineAdapter({ cookie });
  }

  async parseForUser(userId: string | undefined, magnet: unknown): Promise<QuarkOfflineClientPreview> {
    this.requireUser(userId);
    if (typeof magnet !== "string") {
      throw new QuarkOfflineError("INVALID_MAGNET", "请输入包含唯一 BTIH 信息哈希的有效磁力链接");
    }
    // Validate locally before any account lookup; never accept a client Cookie or host.
    const parsed = normalizeMagnet(magnet);
    const adapter = await this.createForUser(userId);
    const resource = await adapter.parse(parsed.canonicalUri);
    return this.storePreview(userId, resource);
  }

  /** No HTTP route exposes this method. Never resolve a preview using client identity. */
  resolvePreviewForUser(userId: string | undefined, previewId: unknown): QuarkOfflinePreviewContext {
    this.requireUser(userId);
    this.cleanupExpired(this.#now());
    if (typeof previewId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(previewId)) {
      throw new QuarkOfflineServiceError("PREVIEW_UNAVAILABLE");
    }
    const preview = this.#previews.get(previewId);
    // Same response for another owner's handle, an expired handle, and a missing one.
    if (!preview || preview.userId !== userId) throw new QuarkOfflineServiceError("PREVIEW_UNAVAILABLE");
    return preview.context;
  }

  private storePreview(userId: string, resource: QuarkOfflineParsedResource): QuarkOfflineClientPreview {
    const now = this.#now();
    this.cleanupExpired(now);
    // Bound memory before insertion; synchronous mutation also covers concurrent parses.
    const ownedIds = Array.from(this.#previews.entries()).filter(([, value]) => value.userId === userId).map(([id]) => id);
    while (ownedIds.length >= PREVIEWS_PER_USER) this.#previews.delete(ownedIds.shift()!);
    while (this.#previews.size >= PREVIEWS_TOTAL) this.#previews.delete(this.#previews.keys().next().value!);
    let previewId = randomUUID();
    for (let attempt = 0; this.#previews.has(previewId) && attempt < 3; attempt += 1) previewId = randomUUID();
    if (this.#previews.has(previewId)) throw new QuarkOfflineServiceError("OFFLINE_SERVICE_ERROR");
    const files = Object.freeze(resource.files.map((file) => Object.freeze({
      id: file.id, parentId: null, name: file.name, path: file.path, kind: "file" as const, size: file.size,
    })));
    const context = {
      previewId, infoHash: resource.infoHash, title: resource.title, totalSize: resource.totalSize, files,
      expiresAt: new Date(now + PREVIEW_TTL_MS).toISOString(),
    } as QuarkOfflinePreviewContext;
    Object.defineProperty(context, "providerToken", { value: resource.providerToken, enumerable: false, writable: false, configurable: false });
    Object.freeze(context);
    this.#previews.set(previewId, { userId, expiresAtMs: now + PREVIEW_TTL_MS, context });
    // Explicit projection prevents a future adapter field from reaching the HTTP response.
    return Object.freeze({ previewId: context.previewId, infoHash: context.infoHash, title: context.title,
      totalSize: context.totalSize, files: context.files, expiresAt: context.expiresAt });
  }

  private cleanupExpired(now: number): void {
    for (const [id, preview] of this.#previews) if (preview.expiresAtMs <= now) this.#previews.delete(id);
  }

  private requireUser(userId: string | undefined): asserts userId is string {
    if (typeof userId !== "string" || !userId.trim() || userId.length > 128) {
      throw new QuarkOfflineServiceError("AUTH_REQUIRED");
    }
  }

  private async credentialForUser(userId: string | undefined): Promise<string | undefined> {
    this.requireUser(userId);
    try {
      const personal = await UserSetting.findOne({ where: { userId }, attributes: ["quarkCookie"] });
      if (typeof personal?.quarkCookie === "string" && personal.quarkCookie.trim()) return personal.quarkCookie;
      const global = await GlobalSetting.findOne({ attributes: ["quarkCookie"] });
      return typeof global?.quarkCookie === "string" && global.quarkCookie.trim() ? global.quarkCookie : undefined;
    } catch {
      throw new QuarkOfflineServiceError("OFFLINE_SERVICE_ERROR");
    }
  }
}
