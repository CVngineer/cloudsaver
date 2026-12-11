import { RequestHandler } from "express";
import { importTorrent } from "../services/TorrentImportService";
import { writeTorrentImportError } from "../middleware/torrentUpload";

export const importTorrentFile: RequestHandler = (req, res) => {
  try {
    // The source file is never persisted or sent upstream; only its validated hash is returned.
    const result = importTorrent(req.body, req.headers["x-torrent-filename"]);
    res.setHeader("Cache-Control", "no-store");
    res.json({ data: result });
  } catch (error) { writeTorrentImportError(res, error); }
};
