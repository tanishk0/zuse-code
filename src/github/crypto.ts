// Encrypts stored GitHub tokens with authenticated encryption and hashes opaque browser credentials.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
export const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export const opaque = () => randomBytes(32).toString("base64url");
export function encrypt(key: Buffer, value: unknown, purpose: string) {
  const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(purpose));
  const data = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return ["1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), data.toString("base64url")].join(".");
}
export function decrypt<T>(key: Buffer, value: string, purpose: string): T {
  const [version, iv, tag, data] = value.split(".");
  if (version !== "1" || !iv || !tag || !data) throw new Error("Invalid encrypted GitHub credential.");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  decipher.setAAD(Buffer.from(purpose)); decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString()) as T;
}
