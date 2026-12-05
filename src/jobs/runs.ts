// Atomically submits, claims, renews and finalizes runs with PostgreSQL fencing independent of Redis delivery.
import { randomUUID } from "node:crypto";
import { transaction } from "../db/database.js";
import { HttpError, Repository } from "../db/repository.js";
import type { RunStatus, AgentEvent } from "../events.js";
import type { PostgresSessionStore } from "../sessions/postgres-store.js";
import { lockQuota, tokenUsage } from "../quotas/budgets.js";
import { quotaSettings } from "../quotas/config.js";

export async function submitRun(repository: Repository, owner: string, session: string, instruction: string) {
  const client = await repository.pool.connect();
  try {
    return await transaction(client, async () => {
      await lockQuota(client);
      const row = (await client.query("SELECT status,model_config FROM sessions WHERE id=$1 AND owner_id=$2 AND status!='deleted' FOR UPDATE", [session, owner])).rows[0];
      if (!row) throw new HttpError(404, "Session not found.");
      if (row.status !== "ready") throw new HttpError(409, "Session is not ready to run.");
      if ((await client.query("SELECT 1 FROM runs WHERE session_id=$1 AND status='waiting_for_user'", [session])).rowCount)
        throw new HttpError(409, "Answer or cancel the pending question before sending another instruction.");
      const active = (await client.query(`SELECT r.session_id FROM runs r JOIN sessions s ON s.id=r.session_id
        WHERE s.owner_id=$1 AND r.status IN ('queued','running')`, [owner])).rows;
      if (active.some((run) => run.session_id === session)) throw new HttpError(409, "An active run already exists in this session.");
      const limits = quotaSettings();
      if (active.length >= limits.activeRuns) throw new HttpError(429, "Active-run allowance exhausted; wait for or cancel the current run.");
      const usage = await tokenUsage(client, owner);
      const reservation = Number(row.model_config.contextWindow);
      if (usage.hourly + reservation > limits.hourlyTokens || usage.weekly + reservation > limits.weeklyTokens)
        throw new HttpError(429, "Token allowance is insufficient for the next model reservation. Check /usage for UTC reset times.");
      const id = randomUUID();
      await client.query("INSERT INTO runs(id,session_id,instruction,status) VALUES($1,$2,$3,'queued')", [id, session, instruction]);
      await client.query("INSERT INTO run_outbox(run_id) VALUES($1)", [id]);
      return id;
    });
  } finally { client.release(); }
}
export async function claimRun(store: PostgresSessionStore, id: string, worker: string, host: string, leaseMs: number) {
  const token = randomUUID();
  const result = await transaction(store.client, async () => {
    await lockQuota(store.client);
    const ready = (await store.client.query("SELECT id FROM runs WHERE id=$1 AND status='queued' AND NOT cancel_requested", [id])).rowCount;
    if (!ready) return { rows: [] };
    const limits = quotaSettings();
    const busy = (await store.client.query(`SELECT (SELECT count(*) FROM runs WHERE status='running')+
      (SELECT count(*) FROM sessions WHERE status='initializing')+
      2*(SELECT count(*) FROM review_builds WHERE active AND expires_at>clock_timestamp()) AS total`)).rows[0].total;
    if (Number(busy) >= limits.globalRuns) throw new HttpError(503, "Deployment sandbox capacity is busy; run remains queued.");
    const duration = Math.min(store.state.model.timeoutMs, limits.runMs);
    const usage = (await store.client.query(`SELECT
      COALESCE(sum(r.compute_ms) FILTER(WHERE r.started_at>=date_trunc('hour',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'),0)::float8 AS hourly,
      COALESCE(sum(r.compute_ms) FILTER(WHERE r.started_at>=date_trunc('day',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'),0)::float8 AS daily
      FROM runs r JOIN sessions s ON s.id=r.session_id WHERE s.owner_id=(SELECT owner_id FROM sessions WHERE id=$1)`, [store.state.id])).rows[0];
    if (usage.hourly + duration > limits.hourlyComputeMs || usage.daily + duration > limits.dailyComputeMs) {
      const error = "Compute allowance is insufficient for this run. Check /usage for UTC reset times.";
      await store.client.query("UPDATE runs SET status='failed',ended_at=now(),error=$2 WHERE id=$1 AND status='queued'", [id, error]);
      await store.client.query("INSERT INTO events(run_id,type,payload) VALUES($1,'run.finished',$2)", [id, { type: "run.finished", status: "failed", error }]);
      return { rows: [] };
    }
    return store.client.query(`UPDATE runs SET status='running',started_at=now(),worker_id=$2,lease_token=$3,
    execution_host=$4,heartbeat_at=now(),lease_expires_at=now()+$5*interval '1 millisecond',
    deadline_at=now()+$6*interval '1 millisecond',compute_ms=$6 WHERE id=$1 AND session_id=$7 AND status='queued' AND NOT cancel_requested RETURNING *`,
    [id, worker, token, host, leaseMs, duration, store.state.id]);
  });
  if (!result.rows[0]) return undefined;
  store.setFence(id, token);
  return result.rows[0];
}
export async function renewRun(repository: Repository, run: string, token: string, leaseMs: number) {
  const result = await repository.pool.query(`UPDATE runs SET heartbeat_at=now(),lease_expires_at=now()+$3*interval '1 millisecond'
    WHERE id=$1 AND lease_token=$2 AND status='running' AND lease_expires_at>clock_timestamp() RETURNING cancel_requested,deadline_at`, [run, token, leaseMs]);
  return result.rows[0];
}
export async function appendFencedEvent(repository: Repository, id: string, token: string, event: AgentEvent) {
  const result = await repository.pool.query(`INSERT INTO events(run_id,type,payload)
    SELECT id,$3,$4 FROM runs WHERE id=$1 AND lease_token=$2 AND status='running' AND lease_expires_at>clock_timestamp() RETURNING sequence`, [id, token, event.type, event]);
  if (!result.rowCount) throw new Error("Execution lease no longer owns event publication.");
}
export async function finishRun(repository: Repository, id: string, token: string, status: RunStatus, error?: string) {
  const client = await repository.pool.connect();
  try {
    return await transaction(client, async () => {
      const result = await client.query(`UPDATE runs SET status=CASE WHEN cancel_requested THEN 'cancelled' ELSE $3 END,ended_at=now(),error=$4,lease_expires_at=NULL,
        compute_ms=LEAST(compute_ms,GREATEST(0,ceil(extract(epoch FROM (clock_timestamp()-started_at))*1000))::integer)
        WHERE id=$1 AND lease_token=$2 AND status='running' AND lease_expires_at>clock_timestamp() RETURNING id,status`, [id, token, status, error ?? null]);
      if (!result.rowCount) return false;
      const finalStatus = result.rows[0].status as RunStatus;
      if (finalStatus === "waiting_for_user") {
        const question = (await client.query(`UPDATE user_questions q SET status='pending',checkpoint_id=s.checkpoint_id
          FROM runs r JOIN sessions s ON s.id=r.session_id WHERE q.run_id=r.id AND r.id=$1 AND q.status='preparing' RETURNING q.id,q.question,q.options`, [id])).rows[0];
        if (!question) throw new Error("Waiting run has no prepared question.");
        await client.query("INSERT INTO events(run_id,type,payload) VALUES($1,'user.question',$2)", [id, { type: "user.question", questionId: question.id, question: question.question, options: question.options }]);
      } else await client.query("UPDATE user_questions SET status='cancelled' WHERE run_id=$1 AND status='preparing'", [id]);
      await client.query("INSERT INTO events(run_id,type,payload) VALUES($1,'run.finished',$2)", [id, { type: "run.finished", status: finalStatus, ...(error ? { error } : {}) }]);
      return true;
    });
  } finally { client.release(); }
}
