// Validates API identity and trusted workspace settings; development tokens are separate from model credentials.
import { resolve } from "node:path";
export const DEV_USER_ID = "11111111-1111-4111-8111-111111111111";
export const UUID_PATTERN = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";
export function apiSettings(env: NodeJS.ProcessEnv = process.env) {
  if (!env.ZUSE_API_TOKEN || env.ZUSE_API_TOKEN.length < 32) throw new Error("Set ZUSE_API_TOKEN to a random development token of at least 32 characters.");
  const owner = env.ZUSE_DEV_USER_ID ?? DEV_USER_ID;
  if (!new RegExp(UUID_PATTERN).test(owner)) throw new Error("Invalid ZUSE_DEV_USER_ID.");
  const raw: unknown = JSON.parse(env.ZUSE_WORKSPACES_JSON ?? '{"fixture":"examples/fixture"}');
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("ZUSE_WORKSPACES_JSON must map aliases to trusted directories.");
  const workspaces = new Map<string, string>();
  for (const [name, path] of Object.entries(raw)) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name) || typeof path !== "string" || !path) throw new Error("Invalid trusted workspace alias.");
    workspaces.set(name, resolve(path));
  }
  const port = Number(env.PORT ?? 3001);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT.");
  return { identities: new Map([[env.ZUSE_API_TOKEN, owner]]), workspaces, host: env.HOST ?? "127.0.0.1", port, owner };
}
