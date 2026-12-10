// Adds missing local development settings without overwriting existing credentials, then prepares PostgreSQL and S3.
import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { loadEnvFile } from "node:process";
import { database, migrate } from "./db/database.js";
import { ObjectStorage, storageOptions } from "./storage/s3.js";
import { inventoryStorage } from "./quotas/inventory.js";

async function main() {
  let existing = "";
  try { existing = await readFile(".env", "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const defaults: Record<string, string> = {
    ZUSE_AUTH_MODE: "development", ZUSE_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    DATABASE_URL: "postgresql://zuse:zuse-local-development@127.0.0.1:54329/zuse",
    REDIS_URL: "redis://127.0.0.1:16379",
    ZUSE_S3_ENDPOINT: "http://127.0.0.1:9000", ZUSE_S3_REGION: "us-east-1", ZUSE_S3_BUCKET: "zuse-checkpoints",
    ZUSE_S3_ACCESS_KEY_ID: "zuse-local", ZUSE_S3_SECRET_ACCESS_KEY: "zuse-local-development", ZUSE_S3_FORCE_PATH_STYLE: "true",
    ZUSE_API_TOKEN: randomBytes(32).toString("hex"), ZUSE_DEV_USER_ID: "11111111-1111-4111-8111-111111111111",
  };
  const lines: string[] = [];
  let changed = false;
  for (const [key, value] of Object.entries(defaults)) {
    const pattern = new RegExp(`^${key}\\s*=([^\\r\\n]*)`, "m");
    const match = existing.match(pattern);
    if (process.env[key]) continue;
    if (!match) lines.push(`${key}=${value}`);
    else if (/^\s*(?:''|""|#.*)?\s*$/.test(match[1]!)) {
      existing = existing.replace(pattern, () => `${key}=${value}`); changed = true;
    }
  }
  if (lines.length || changed) await writeFile(".env", existing + (lines.length ? "\n# Local PostgreSQL/S3 and API settings; generated token is private.\n" + lines.join("\n") + "\n" : ""), { mode: 0o600 });
  loadEnvFile(".env");
  const pool = database();
  const objects = new ObjectStorage(storageOptions());
  try {
    await migrate(pool); await objects.initialize(); await inventoryStorage(pool, objects);
    console.log("Local migrations, object bucket and storage quota inventory are ready. Existing model credentials were preserved; API token was not printed.");
  }
  finally { objects.close(); await pool.end(); }
}
main().catch(() => { console.error("Local setup failed. Check Docker services and .env settings."); process.exitCode = 1; });
