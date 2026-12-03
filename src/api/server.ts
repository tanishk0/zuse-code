// Starts the PostgreSQL/S3-backed HTTP API and drains tracked runs before releasing its infrastructure clients.
import { loadConfig } from "../config.js";
import { database } from "../db/database.js";
import { Repository } from "../db/repository.js";
import { ObjectStorage, storageOptions } from "../storage/s3.js";
import { apiSettings } from "./config.js";
import { SessionService } from "./service.js";
import { createApp } from "./app.js";

async function main() {
  const settings = apiSettings();
  const pool = database();
  const objects = new ObjectStorage(storageOptions());
  const repository = new Repository(pool);
  const service = new SessionService(repository, objects, loadConfig(), settings.workspaces);
  const app = createApp(service, settings.identities);
  let stopping = false;
  const stop = async () => {
    if (stopping) return; stopping = true;
    try { await app.close(); } finally { objects.close(); await pool.end(); }
  };
  try {
    await pool.query("SELECT 1 FROM schema_migrations WHERE name='001_sessions.sql'");
    await objects.ready();
    await repository.user(settings.owner);
    await service.recover();
    await app.listen({ host: settings.host, port: settings.port });
    console.log(`Zuse API listening on ${settings.host}:${settings.port}. Development bearer authentication; in-process execution (no job queue yet).`);
    process.once("SIGINT", () => { void stop().catch(() => { process.exitCode = 1; }); });
    process.once("SIGTERM", () => { void stop().catch(() => { process.exitCode = 1; }); });
  } catch (error) { await stop(); throw error; }
}
main().catch(() => { console.error("API startup failed. Check environment settings, migrations, PostgreSQL and object storage."); process.exitCode = 1; });
