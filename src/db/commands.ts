// Applies database migrations or explicitly initializes the configured S3 bucket from the command line.
import { database, migrate } from "./database.js";
import { ObjectStorage, storageOptions } from "../storage/s3.js";

async function main() {
  if (process.argv[2] === "migrate") {
    const pool = database(); try { await migrate(pool); console.log("Database migrations applied."); } finally { await pool.end(); }
  } else if (process.argv[2] === "storage") {
    const objects = new ObjectStorage(storageOptions());
    try { await objects.initialize(); console.log("Object storage bucket is ready."); } finally { objects.close(); }
  } else throw new Error("Use migrate or storage.");
}
main().catch((error: unknown) => { console.error(error instanceof Error ? error.message : "Infrastructure setup failed."); process.exitCode = 1; });
