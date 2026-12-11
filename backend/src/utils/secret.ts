import crypto from "crypto";
import { config } from "../config";

const key = crypto.createHash("sha256").update(config.jwtSecret).digest();
const prefix = "enc:v1:";

export function encryptSecret(value: string | undefined | null): string {
  if (!value) return "";
  if (value.startsWith(prefix)) return value;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return `${prefix}${Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64")}`;
}

export function decryptSecret(value: string | undefined | null): string {
  if (!value) return "";
  if (!value.startsWith(prefix)) return value;
  try {
    const raw = Buffer.from(value.slice(prefix.length), "base64");
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("凭据解密失败，请检查 JWT_SECRET 是否保持不变");
  }
}
