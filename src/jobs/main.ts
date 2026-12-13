// Starts an independent BullMQ agent worker; API shutdown does not stop this process or its queued runs.
import { ModelConfigSource } from "../model-config.js";
import { database } from "../db/database.js";
import { Repository } from "../db/repository.js";
import { ObjectStorage, storageOptions } from "../storage/s3.js";
import { jobSettings } from "./config.js";
import { AgentWorker } from "./worker.js";
import { githubRuntime } from "../github/runtime.js";
import { ReviewService } from "../review/service.js";
import { PublishingWorker } from "../publishing/worker.js";

async function main() {
  const pool = database();
  const objects = new ObjectStorage(storageOptions());
  const github = await githubRuntime(pool);
  const models = new ModelConfigSource();
  const worker = new AgentWorker(new Repository(pool), objects, () => models.config(), jobSettings(), (message) => console.log(message), github?.repositories);
  const publisher = new PublishingWorker(worker.repository, new ReviewService(worker.repository, objects), worker.settings, github?.repositories);
  let stopping = false;
  const stop = async () => {
    if (stopping) return; stopping = true;
    try { await Promise.all([worker.close(), publisher.close()]); } finally {
      objects.close(); await pool.end();
      if (process.connected) process.disconnect();
    }
  };
  try {
    const migration = await pool.query("SELECT 1 FROM schema_migrations WHERE name='011_pi_history_heads.sql'");
    if (!migration.rowCount) throw new Error("Apply migrations before starting the worker.");
    await objects.ready(); await worker.start(); await publisher.start();
    console.log(`Agent worker ${worker.id} and publishing queue ready; execution host ${worker.settings.executionHost}.`);
    process.once("SIGINT", () => { void stop().catch(() => { process.exitCode = 1; }); });
    process.once("SIGTERM", () => { void stop().catch(() => { process.exitCode = 1; }); });
    process.on("message", (message) => {
      if ((message as { type?: string })?.type === "zuse.shutdown") void stop().catch(() => { process.exitCode = 1; });
    });
  } catch (error) { await stop(); throw error; }
}
main().catch(() => { console.error("Worker failed to start. Check migrations, Redis, PostgreSQL and object storage."); process.exitCode = 1; });
