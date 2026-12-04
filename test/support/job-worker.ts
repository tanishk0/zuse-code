// Runs the real BullMQ worker in a child process so integration tests can kill execution independently of the API.
import { database } from "../../src/db/database.js";
import { Repository } from "../../src/db/repository.js";
import { ObjectStorage, type ObjectStorageOptions } from "../../src/storage/s3.js";
import { AgentWorker } from "../../src/jobs/worker.js";
import type { JobSettings } from "../../src/jobs/config.js";
import type { AgentConfig } from "../../src/config.js";

async function main() {
  const options = JSON.parse(process.argv[2]!) as { url: string; storage: ObjectStorageOptions; settings: JobSettings; model: AgentConfig };
  const pool = database(options.url);
  const objects = new ObjectStorage(options.storage);
  const worker = new AgentWorker(new Repository(pool), objects, options.model, options.settings);
  await worker.start(); process.send?.({ ready: true });
  const stop = async () => { await worker.close(); objects.close(); await pool.end(); process.disconnect?.(); };
  process.once("SIGTERM", () => { void stop(); });
  process.once("SIGINT", () => { void stop(); });
}
main().catch((error: unknown) => { process.send?.({ error: error instanceof Error ? error.message : "Worker failed." }); process.exitCode = 1; });
