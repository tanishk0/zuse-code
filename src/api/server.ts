// Starts the HTTP API; submitted runs belong to the durable outbox and survive API shutdown.
import { loadModelSettings } from "../config.js";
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
  const service = new SessionService(repository, objects, loadModelSettings(), settings.workspaces);
  const app = createApp(service, settings.identities);
  let stopping = false;
  const stop = async () => {
    if (stopping) return; stopping = true;
    try { await app.close(); } finally { objects.close(); await pool.end(); }
  };
  try {
    const migration = await pool.query("SELECT 1 FROM schema_migrations WHERE name='002_durable_runs.sql'");
    if (!migration.rowCount) throw new Error("Apply database migrations before starting the API.");
    await objects.ready();
    await repository.user(settings.owner);
    await app.listen({ host: settings.host, port: settings.port });
    console.log(`Zuse API listening on ${settings.host}:${settings.port}. Agent runs are submitted to the durable outbox; start a separate worker.`);
    process.once("SIGINT", () => { void stop().catch(() => { process.exitCode = 1; }); });
    process.once("SIGTERM", () => { void stop().catch(() => { process.exitCode = 1; }); });
  } catch (error) { await stop(); throw error; }
}
main().catch(() => { console.error("API startup failed. Check environment settings, migrations, PostgreSQL and object storage."); process.exitCode = 1; });
