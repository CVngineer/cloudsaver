import { raw, Request, RequestHandler, Response } from "express";
import { MAX_TORRENT_BYTES, TorrentImportError } from "../services/TorrentImportService";

export function writeTorrentImportError(res: Response, error: unknown): void {
  const failure = error instanceof TorrentImportError ? error : new TorrentImportError("TORRENT_IMPORT_FAILED");
  res.setHeader("Cache-Control", "no-store");
  res.status(failure.httpStatus).json({ code: failure.code, message: failure.message });
}

const parseBody = raw({ type: "application/x-bittorrent", limit: MAX_TORRENT_BYTES, inflate: false });

/** Mounted after the application's authentication middleware; bounded memory only. */
export const torrentUpload: RequestHandler = (req: Request, res, next) => {
  if (!req.user?.userId) { res.status(401).json({ code: "AUTH_REQUIRED", message: "请先登录 CloudSaver" }); return; }
  const contentType = req.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase();
  if (contentType !== "application/x-bittorrent") { writeTorrentImportError(res, new TorrentImportError("TORRENT_UNSUPPORTED_TYPE")); return; }
  if (req.headers["content-encoding"] && req.headers["content-encoding"] !== "identity") { writeTorrentImportError(res, new TorrentImportError("TORRENT_UNSUPPORTED_ENCODING")); return; }
  parseBody(req, res, (error?: { type?: string }) => {
    if (error) { writeTorrentImportError(res, new TorrentImportError(error.type === "entity.too.large" ? "TORRENT_TOO_LARGE" : "TORRENT_INVALID")); return; }
    next();
  });
};
