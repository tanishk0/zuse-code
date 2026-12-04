// Starts an independent BullMQ agent worker; API shutdown does not stop this process or its queued runs.
import { loadConfig } from "../config.js";
import { database } from "../db/database.js";
import { Repository } from "../db/repository.js";
import { ObjectStorage, storageOptions } from "../storage/s3.js";
import { jobSettings } from "./config.js";
import { AgentWorker } from "./worker.js";

async function main() {
  const pool = database();
  const objects = new ObjectStorage(storageOptions());
  const worker = new AgentWorker(new Repository(pool), objects, loadConfig(), jobSettings(), (message) => console.log(message));
  let stopping = false;
  const stop = async () => {
    if (stopping) return; stopping = true;
    try { await worker.close(); } finally { objects.close(); await pool.end(); }
  };
  try {
    const migration = await pool.query("SELECT 1 FROM schema_migrations WHERE name='002_durable_runs.sql'");
    if (!migration.rowCount) throw new Error("Apply migrations before starting the worker.");
    await objects.ready(); await worker.start();
    console.log(`Agent worker ${worker.id} ready; execution host ${worker.settings.executionHost}.`);
    process.once("SIGINT", () => { void stop().catch(() => { process.exitCode = 1; }); });
    process.once("SIGTERM", () => { void stop().catch(() => { process.exitCode = 1; }); });
  } catch (error) { await stop(); throw error; }
}
main().catch(() => { console.error("Worker failed to start. Check migrations, Redis, PostgreSQL and object storage."); process.exitCode = 1; });
