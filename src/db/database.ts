// Configures PostgreSQL connections and runs checksummed SQL migrations atomically under a migration lock.
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import { Pool, type PoolClient } from "pg";

export function database(url = process.env.DATABASE_URL) {
  if (!url) throw new Error("Set DATABASE_URL to a PostgreSQL connection URL.");
  const pool = new Pool({ connectionString: url, max: 15, connectionTimeoutMillis: 5000, idleTimeoutMillis: 10000, query_timeout: 5000, statement_timeout: 10000 });
  pool.on("error", () => { /* active stores detect connection loss and stop writing */ });
  return pool;
}
export async function transaction<T>(client: PoolClient, action: () => Promise<T>): Promise<T> {
  await client.query("BEGIN");
  try { const result = await action(); await client.query("COMMIT"); return result; }
  catch (error) { await client.query("ROLLBACK"); throw error; }
}
export async function migrate(pool: Pool, directory = resolve("migrations")) {
  const client = await pool.connect();
  try {
    await transaction(client, async () => {
      await client.query("SELECT pg_advisory_xact_lock(7240198)");
      await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())");
      for (const name of (await readdir(directory)).filter((file) => /^\d+.*\.sql$/.test(file)).sort()) {
        const sql = await readFile(join(directory, name), "utf8");
        const hash = createHash("sha256").update(sql).digest("hex");
        const previous = await client.query<{ checksum: string }>("SELECT checksum FROM schema_migrations WHERE name=$1", [name]);
        if (previous.rows[0]) {
          if (previous.rows[0].checksum !== hash) throw new Error(`Applied migration was modified: ${name}`);
          continue;
        }
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations(name,checksum) VALUES ($1,$2)", [name, hash]);
      }
    });
  } finally { client.release(); }
}
