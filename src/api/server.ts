// Starts the HTTP API; submitted runs belong to the durable outbox and survive API shutdown.
import { ModelConfigSource } from "../model-config.js";
import { database } from "../db/database.js";
import { Repository } from "../db/repository.js";
import { ObjectStorage, storageOptions } from "../storage/s3.js";
import { apiSettings } from "./config.js";
import { SessionService } from "./service.js";
import { createApp } from "./app.js";
import { githubRuntime } from "../github/runtime.js";
import { serveFrontend } from "./frontend.js";
import { RunQueue } from "../jobs/queue.js";
import { jobSettings } from "../jobs/config.js";
import { executionReady } from "../jobs/health.js";

async function main() {
  const settings = apiSettings();
  const pool = database();
  const objects = new ObjectStorage(storageOptions());
  const repository = new Repository(pool);
  const github = await githubRuntime(pool);
  const models = new ModelConfigSource();
  const service = new SessionService(repository, objects, () => models.settings(), settings.workspaces, github?.repositories);
  const transport = new RunQueue(repository, jobSettings());
  const app = createApp(service, settings.identities, github?.auth, () => executionReady(transport, !!github));
  await serveFrontend(app);
  let stopping = false;
  const stop = async () => {
    if (stopping) return; stopping = true;
    try { await app.close(); } finally {
      await transport.close(); objects.close(); await pool.end();
      if (process.connected) process.disconnect();
    }
  };
  try {
    const migration = await pool.query("SELECT 1 FROM schema_migrations WHERE name='011_pi_history_heads.sql'");
    if (!migration.rowCount) throw new Error("Apply database migrations before starting the API.");
    await objects.ready();
    if (settings.mode === "development") await repository.user(settings.owner);
    await app.listen({ host: settings.host, port: settings.port });
    console.log(`Zuse API listening on ${settings.host}:${settings.port}. Agent runs are submitted to the durable outbox; start a separate worker.`);
    process.once("SIGINT", () => { void stop().catch(() => { process.exitCode = 1; }); });
    process.once("SIGTERM", () => { void stop().catch(() => { process.exitCode = 1; }); });
    process.on("message", (message) => {
      if ((message as { type?: string })?.type === "zuse.shutdown") void stop().catch(() => { process.exitCode = 1; });
    });
  } catch (error) { await stop(); throw error; }
}
main().catch(() => { console.error("API startup failed. Check environment settings, migrations, PostgreSQL and object storage."); process.exitCode = 1; });
