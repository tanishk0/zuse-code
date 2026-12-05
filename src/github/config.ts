// Loads GitHub App credentials and validates the browser origin and encryption key without printing secrets.
import { createPrivateKey, type KeyObject } from "node:crypto";
import { readFile } from "node:fs/promises";

export interface GitHubSettings {
  appId: string; clientId: string; clientSecret: string; privateKey: KeyObject; encryptionKey: Buffer;
  origin: string; callback: string; secure: boolean;
}
export async function githubSettings(env: NodeJS.ProcessEnv = process.env): Promise<GitHubSettings> {
  const appId = env.ZUSE_GITHUB_APP_ID ?? "", clientId = env.ZUSE_GITHUB_CLIENT_ID ?? "";
  const clientSecret = env.ZUSE_GITHUB_CLIENT_SECRET ?? "";
  if (!/^\d+$/.test(appId) || !clientId || !clientSecret || !env.ZUSE_GITHUB_PRIVATE_KEY_FILE)
    throw new Error("Configure the GitHub App ID, client ID/secret and private-key file.");
  const encryptionKey = Buffer.from(env.ZUSE_TOKEN_ENCRYPTION_KEY ?? "", "base64");
  if (encryptionKey.length !== 32 || encryptionKey.toString("base64") !== env.ZUSE_TOKEN_ENCRYPTION_KEY)
    throw new Error("ZUSE_TOKEN_ENCRYPTION_KEY must be a base64-encoded random 32-byte key.");
  const url = new URL(env.ZUSE_PUBLIC_ORIGIN ?? "http://127.0.0.1:3001");
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/" ||
      (url.protocol !== "https:" && !(local && url.protocol === "http:")) || (env.NODE_ENV === "production" && url.protocol !== "https:"))
    throw new Error("ZUSE_PUBLIC_ORIGIN must be an HTTPS origin; local development may use HTTP.");
  const privateKey = createPrivateKey(await readFile(env.ZUSE_GITHUB_PRIVATE_KEY_FILE));
  if (privateKey.asymmetricKeyType !== "rsa" || (privateKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048)
    throw new Error("The GitHub App key must be RSA with at least 2048 bits.");
  return { appId, clientId, clientSecret, privateKey, encryptionKey, origin: url.origin,
    callback: `${url.origin}/auth/github/callback`, secure: url.protocol === "https:" };
}
