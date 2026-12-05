// Meters trusted web calls before network access using the current execution fence and shared PostgreSQL quotas.
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { transaction } from "../db/database.js";
import { lockQuota } from "../quotas/budgets.js";
import type { WebSettings } from "./config.js";
export async function admitWeb(pool: Pool, run: string, fence: string, kind: "search" | "fetch", limits: WebSettings) {
  const client = await pool.connect();
  try { await transaction(client, async () => {
    await lockQuota(client);
    const row = (await client.query(`SELECT s.owner_id FROM runs r JOIN sessions s ON s.id=r.session_id WHERE r.id=$1 AND r.lease_token=$2
      AND r.status='running' AND NOT r.cancel_requested AND r.lease_expires_at>clock_timestamp() AND r.deadline_at>clock_timestamp()`, [run, fence])).rows[0];
    if (!row) throw new Error("Web tool no longer owns a live run.");
    const counts = (await client.query(`SELECT count(*) FILTER(WHERE owner_id=$1 AND created_at>clock_timestamp()-interval '1 hour')::int AS hourly,
      count(*) FILTER(WHERE created_at>clock_timestamp()-interval '60 seconds')::int AS recent,
      count(*) FILTER(WHERE run_id=$2)::int AS run FROM web_requests`, [row.owner_id, run])).rows[0];
    if (counts.hourly >= limits.hourlyRequests || counts.recent >= limits.globalRpm || counts.run >= limits.perRunRequests)
      throw new Error("Web request allowance exhausted; wait for its window to reset or continue without web access.");
    await client.query("INSERT INTO web_requests(id,owner_id,run_id,kind) VALUES($1,$2,$3,$4)", [randomUUID(), row.owner_id, run, kind]);
  }); } finally { client.release(); }
}
