// Run from the unpacked release. No local .env, account tokens or Docker credentials are bundled.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { parseEnv } from "node:util";
import { apiSettings } from "../dist/src/api/config.js";
import { loadConfig } from "../dist/src/config.js";
import { githubSettings } from "../dist/src/github/config.js";
import { jobSettings } from "../dist/src/jobs/config.js";
import { quotaSettings } from "../dist/src/quotas/config.js";
import { webSettings } from "../dist/src/web/config.js";
import { database, migrate } from "../dist/src/db/database.js";
import { ObjectStorage, storageOptions } from "../dist/src/storage/s3.js";
import { SANDBOX_IMAGE } from "../dist/src/sandbox/docker.js";

const action = process.argv[2];
const file = process.env.ZUSE_HOST_CONFIG || "/etc/zuse/host.env";
const secret = () => randomBytes(32).toString("hex");
function initialize() {
  const settings = `# Private staging only. Keep this file outside the app directory.
NODE_ENV=development
ZUSE_AUTH_MODE=development
ZUSE_API_TOKEN=${secret()}
ZUSE_TOKEN_ENCRYPTION_KEY=${randomBytes(32).toString("base64")}
ZUSE_DB_PASSWORD=${secret()}
ZUSE_REDIS_PASSWORD=${secret()}
ZUSE_S3_ACCESS_KEY_ID=zuse-${randomBytes(6).toString("hex")}
ZUSE_S3_SECRET_ACCESS_KEY=${secret()}
ZUSE_BASE_URL=https://integrate.api.nvidia.com/v1
ZUSE_MODEL=
ZUSE_API_KEY=
ZUSE_CONTEXT_WINDOW=32768
ZUSE_MAX_OUTPUT_TOKENS=4096
ZUSE_WORKER_CONCURRENCY=1
ZUSE_GLOBAL_SANDBOXES=2
ZUSE_USER_ACTIVE_RUNS=1
ZUSE_SAVED_WORKSPACES=3
ZUSE_STORAGE_BYTES=2147483648
ZUSE_RETAINED_CHECKPOINTS=5
ZUSE_SANDBOX_NETWORK=offline
# GitHub mode requires NODE_ENV=production, ZUSE_AUTH_MODE=github and HTTPS.
# ZUSE_PUBLIC_ORIGIN=
# ZUSE_GITHUB_APP_ID=
# ZUSE_GITHUB_CLIENT_ID=
# ZUSE_GITHUB_CLIENT_SECRET=
# ZUSE_GITHUB_PRIVATE_KEY_FILE=/etc/zuse/github.pem
`;
  writeFileSync(file, settings, { flag: "wx", mode: 0o600 });
  console.log("Created private settings. Set ZUSE_MODEL and ZUSE_API_KEY before starting.");
}

async function configure() {
  if (existsSync(".env")) throw Error("Use a clean release directory without a local .env.");
  if (process.platform !== "win32" && (statSync(file).mode & 0o077))
    throw Error("Restrict the host settings file to its owner (chmod 600).");
  const env = parseEnv(readFileSync(file, "utf8"));
  for (const key of ["ZUSE_DB_PASSWORD", "ZUSE_REDIS_PASSWORD", "ZUSE_S3_SECRET_ACCESS_KEY"]) {
    if (!/^[a-f0-9]{64}$/.test(env[key] ?? "")) throw Error("Missing or invalid " + key);
  }
  if (!/^[\w-]{3,20}$/.test(env.ZUSE_S3_ACCESS_KEY_ID ?? "")) throw Error("Invalid storage access ID.");
  Object.assign(process.env, env, {
    HOST: "127.0.0.1", PORT: "13001",
    DATABASE_URL: "postgresql://zuse:" + env.ZUSE_DB_PASSWORD + "@127.0.0.1:25432/zuse",
    REDIS_URL: "redis://:" + env.ZUSE_REDIS_PASSWORD + "@127.0.0.1:26379",
    ZUSE_S3_ENDPOINT: "http://127.0.0.1:29000", ZUSE_S3_FORCE_PATH_STYLE: "true",
    ZUSE_S3_BUCKET: "zuse-checkpoints", ZUSE_S3_REGION: "us-east-1",
    ZUSE_WORKSPACES_JSON: '{"fixture":"examples/fixture"}',
  });
  if (!((env.NODE_ENV === "production" && env.ZUSE_AUTH_MODE === "github") ||
        (env.NODE_ENV === "development" && env.ZUSE_AUTH_MODE === "development")))
    throw Error("Choose explicit development/SSH or production/GitHub settings.");
  if (apiSettings().mode === "github") await githubSettings();
  loadConfig();
  jobSettings();
  webSettings();
  storageOptions();
  if (quotaSettings().globalRuns < 2) throw Error("Review requires at least two global sandbox slots.");
  if (!existsSync("web/dist/index.html")) throw Error("Missing built UI.");
}

async function prepare() {
  execFileSync("docker", ["image", "inspect", SANDBOX_IMAGE], { stdio: "ignore" });
  execFileSync("docker", ["compose", "-p", process.env.ZUSE_COMPOSE_PROJECT || "zuse-host",
    "-f", "compose.yaml", "-f", "deploy/compose.yaml", "up", "-d", "--wait", "--wait-timeout", "120"], { stdio: "inherit" });
  const pool = database();
  const objects = new ObjectStorage(storageOptions());
  try {
    await migrate(pool);
    // RustFS can still be initializing after Compose reports a running container.
    for (let attempt = 0; ; attempt++) {
      try { await objects.initialize(); break; }
      catch (error) { if (attempt >= 20) throw error; await delay(1500); }
    }
  } finally { objects.close(); await pool.end(); }
  console.log("Database migrations and checkpoint storage ready.");
}

async function main() {
  if (action === "init") return initialize();
  if (action === "status") {
    const disk = statfsSync(".");
    console.log("Release disk available (GiB):", Math.floor(disk.bavail * disk.bsize / 2 ** 30));
    const response = await fetch("http://127.0.0.1:13001/readyz", { signal: AbortSignal.timeout(10000) });
    if (!response.ok || (await response.json()).status !== "ready") throw Error("Readiness failed.");
    return console.log("API, database, storage, queue, worker heartbeat and sandbox image ready.");
  }
  await configure();
  switch (action) {
    case "check": return console.log("Host configuration valid.");
    case "prepare": return prepare();
    case "api": return import("../dist/src/api/server.js");
    case "worker": return import("../dist/src/jobs/main.js");
    default: throw Error("Expected init, check, prepare, api, worker or status.");
  }
}
main().catch(error => {
  // Never print upstream request objects, environment values or connection strings.
  console.error("Host command failed.", error.code === "EEXIST" ? "Existing settings preserved." :
    error.constructor === Error && !error.message.includes("://") ? error.message.split("\n")[0] : "Check configuration, Docker and service logs.");
  process.exitCode = 1;
});
