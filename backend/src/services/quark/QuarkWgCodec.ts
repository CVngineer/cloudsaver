import crypto from "crypto";

/**
 * Quark parse transport framing, verified against the live parse endpoint on
 * 2026-11-14 (HTTP 200 / status 200 / code 0 with a token and four parsed files).
 * This verifies parse compatibility only; submission/progress remain separate.
 * Format: Base64(UInt16BE(13801) || AES-128-CBC-PKCS7(UTF8(JSON))).
 * The fixed key/IV are protocol constants, not an account credential.
 * A deterministic request vector is locked in quark-parse-probe.test.mjs.
 */
export function encodeWgJson(payload: unknown): string {
  const key = Buffer.from("2106f55fd41e800c", "ascii");
  const cipher = crypto.createCipheriv("aes-128-cbc", key, key);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  const framing = Buffer.alloc(2);
  framing.writeUInt16BE(13801, 0);
  return Buffer.concat([framing, ciphertext]).toString("base64");
}
