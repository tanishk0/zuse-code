// Serializes admission in PostgreSQL and keeps uncertain or interrupted usage charged rather than silently refunded.
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { transaction } from "../db/database.js";
import { HttpError } from "../db/repository.js";
import { quotaSettings, type QuotaSettings } from "./config.js";
import { webSettings } from "../web/config.js";

export const QUOTA_LOCK = 7240199;
export async function lockQuota(client: PoolClient) {
  // One deployment-wide lock gives rate, user and compute admissions the same ordering across processes.
  await client.query("SELECT pg_advisory_xact_lock($1)", [QUOTA_LOCK]);
}
async function tokenUsage(client: Pool | PoolClient, owner: string) {
  // Admission reads usage before reserve() can run. Settle expired crash reservations
  // here too, otherwise an old outstanding charge can block resuming forever after UTC resets.
  await client.query("UPDATE model_requests SET finished_at=clock_timestamp(),accounting='conservative' WHERE finished_at IS NULL AND expires_at<clock_timestamp()");
  return (await client.query(`SELECT
      (date_trunc('hour',now() AT TIME ZONE 'UTC')+interval '1 hour') AT TIME ZONE 'UTC' AS "hourlyReset",
      (date_trunc('day',now() AT TIME ZONE 'UTC')+interval '1 day') AT TIME ZONE 'UTC' AS "dailyReset",
      (date_trunc('week',now() AT TIME ZONE 'UTC')+interval '1 week') AT TIME ZONE 'UTC' AS "weeklyReset",
    COALESCE(sum(charged_tokens) FILTER (WHERE created_at>=date_trunc('hour',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' OR finished_at IS NULL),0)::float8 AS hourly,
    COALESCE(sum(charged_tokens) FILTER (WHERE created_at>=date_trunc('week',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' OR finished_at IS NULL),0)::float8 AS weekly
    FROM model_requests WHERE owner_id=$1`, [owner])).rows[0] as { hourly: number; weekly: number; hourlyReset: Date; weeklyReset: Date; dailyReset: Date };
}

export async function checkUsage(client: PoolClient, owner: string, limits: QuotaSettings, required: number) {
  const usage = await tokenUsage(client, owner);
  const errors: string[] = [];
  if (usage.hourly + required > limits.hourlyTokens)
    errors.push(`Hourly usage limit reached. Resets at ${usage.hourlyReset.toISOString()}.`);
  if (usage.weekly + required > limits.weeklyTokens)
    errors.push(`Weekly usage limit reached. Resets at ${usage.weeklyReset.toISOString()}.`);
  if (errors.length) throw new HttpError(429, errors.join(" "));
}
export class Budgets {
  constructor(readonly pool: Pool, readonly limits: QuotaSettings = quotaSettings()) {}
  async reserve(run: string, fence: string, model: string, tokens: number) {
    const client = await this.pool.connect();
    try {
      return await transaction(client, async () => {
        await lockQuota(client);
        // A crashed gateway retains its charge; active streams renew their separate reservation lease.
        await client.query("UPDATE model_requests SET finished_at=clock_timestamp(),accounting='conservative' WHERE finished_at IS NULL AND expires_at<clock_timestamp()");
        const row = (await client.query(`SELECT s.owner_id FROM runs r JOIN sessions s ON s.id=r.session_id
          WHERE r.id=$1 AND r.lease_token=$2 AND r.status='running' AND NOT r.cancel_requested
          AND r.lease_expires_at>clock_timestamp() AND s.status='ready'`, [run, fence])).rows[0];
        if (!row) throw new HttpError(409, "Model request no longer owns a live run.");
        await checkUsage(client, row.owner_id, this.limits, tokens);
        const global = (await client.query(`SELECT count(*) FILTER (WHERE created_at>clock_timestamp()-interval '60 seconds')::int AS recent,
          count(*) FILTER (WHERE finished_at IS NULL)::int AS active FROM model_requests`)).rows[0];
        if (global.recent >= this.limits.providerRpm || global.active >= this.limits.providerConcurrency)
          throw new HttpError(429, "Model provider is at its request or concurrency limit; try again shortly.");
        const id = randomUUID();
        await client.query(`INSERT INTO model_requests(id,owner_id,run_id,model,reserved_tokens,charged_tokens,expires_at)
          VALUES($1,$2,$3,$4,$5,$5,clock_timestamp()+$6*interval '1 millisecond')`,
        [id, row.owner_id, run, model, tokens, this.limits.requestIdleTimeoutMs + 30000]);
        return id;
      });
    } finally { client.release(); }
  }
  async renew(id: string, run: string, fence: string) {
    const result = await this.pool.query(`UPDATE model_requests m SET expires_at=clock_timestamp()+$4*interval '1 millisecond'
      FROM runs r WHERE m.id=$1 AND m.run_id=r.id AND r.id=$2 AND r.lease_token=$3
      AND r.status='running' AND NOT r.cancel_requested AND r.lease_expires_at>clock_timestamp()
      AND m.finished_at IS NULL AND m.expires_at>clock_timestamp() RETURNING m.id`,
      [id, run, fence, this.limits.requestIdleTimeoutMs + 30000]);
    return result.rowCount === 1;
  }
  async settle(id: string, reported?: number) {
    const valid = Number.isSafeInteger(reported) && reported! >= 0;
    // Idempotent: late settlement after crash reconciliation cannot refund an already closed reservation.
    await this.pool.query(`UPDATE model_requests SET charged_tokens=CASE WHEN $2::bigint IS NULL THEN reserved_tokens ELSE $2 END,
      accounting=CASE WHEN $2::bigint IS NULL THEN 'conservative' ELSE 'reported' END,finished_at=clock_timestamp()
      WHERE id=$1 AND finished_at IS NULL`, [id, valid ? reported : null]);
  }
  async usage(owner: string) {
    const { hourlyReset, weeklyReset, dailyReset, ...tokens } = await tokenUsage(this.pool, owner);
    const compute = (await this.pool.query(`SELECT
      COALESCE(sum(CASE WHEN r.status='running' THEN GREATEST(0,extract(epoch FROM (clock_timestamp()-r.started_at))*1000) ELSE compute_ms END) FILTER(WHERE r.started_at>=date_trunc('hour',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'),0)::float8 AS hourly,
      COALESCE(sum(CASE WHEN r.status='running' THEN GREATEST(0,extract(epoch FROM (clock_timestamp()-r.started_at))*1000) ELSE compute_ms END) FILTER(WHERE r.started_at>=date_trunc('day',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'),0)::float8 AS daily
      FROM runs r JOIN sessions s ON s.id=r.session_id WHERE s.owner_id=$1`, [owner])).rows[0];
    const stored = (await this.pool.query("SELECT COALESCE(sum(bytes),0)::float8 AS bytes FROM storage_usage WHERE owner_id=$1", [owner])).rows[0].bytes;
    const web = (await this.pool.query("SELECT count(*)::int AS hourly FROM web_requests WHERE owner_id=$1 AND created_at>clock_timestamp()-interval '1 hour'", [owner])).rows[0];
    const resets = { hourly: hourlyReset, weekly: weeklyReset, daily: dailyReset };
    return { tokens: { ...tokens, hourlyLimit: this.limits.hourlyTokens, weeklyLimit: this.limits.weeklyTokens,
      hourlyRemaining: Math.max(0, this.limits.hourlyTokens - tokens.hourly), weeklyRemaining: Math.max(0, this.limits.weeklyTokens - tokens.weekly) },
      computeMs: compute, storedBytes: stored, webRequests: { hourly: web.hourly, hourlyLimit: webSettings().hourlyRequests, window: "rolling_60_minutes" }, limits: this.limits, resets, accounting: "Tokens include outstanding and uncertain reservations. Compute time is informational, with no hourly/daily compute allowance or active-run deadline." };
  }
  async storage(client: PoolClient, session: string, key: string, bytes: number) {
    await transaction(client, async () => {
      await lockQuota(client);
      const row = (await client.query("SELECT owner_id FROM sessions WHERE id=$1 AND status!='deleted'", [session])).rows[0];
      if (!row) throw new HttpError(404, "Session not found.");
      const total = (await client.query("SELECT COALESCE(sum(bytes),0)::float8 AS bytes FROM storage_usage WHERE owner_id=$1", [row.owner_id])).rows[0].bytes;
      if (total + bytes > this.limits.storageBytes) throw new HttpError(429, "Saved storage allowance exhausted; delete unused sessions.");
      await client.query("INSERT INTO stored_objects(object_key,owner_id,session_id,bytes) VALUES($1,$2,$3,$4)", [key, row.owner_id, session, bytes]);
    });
  }
}
