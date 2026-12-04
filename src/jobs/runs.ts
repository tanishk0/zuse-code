// Atomically submits, claims, renews and finalizes runs with PostgreSQL fencing independent of Redis delivery.
import { randomUUID } from "node:crypto";
import { transaction } from "../db/database.js";
import { HttpError, Repository } from "../db/repository.js";
import type { RunStatus, AgentEvent } from "../events.js";
import type { PostgresSessionStore } from "../sessions/postgres-store.js";

export async function submitRun(repository: Repository, owner: string, session: string, instruction: string) {
  const client = await repository.pool.connect();
  try {
    return await transaction(client, async () => {
      const row = (await client.query("SELECT status FROM sessions WHERE id=$1 AND owner_id=$2 AND status!='deleted' FOR UPDATE", [session, owner])).rows[0];
      if (!row) throw new HttpError(404, "Session not found.");
      if (row.status !== "ready") throw new HttpError(409, "Session is not ready to run.");
      const id = randomUUID();
      await client.query("INSERT INTO runs(id,session_id,instruction,status) VALUES($1,$2,$3,'queued')", [id, session, instruction]);
      await client.query("INSERT INTO run_outbox(run_id) VALUES($1)", [id]);
      return id;
    });
  } finally { client.release(); }
}
export async function claimRun(store: PostgresSessionStore, id: string, worker: string, host: string, leaseMs: number) {
  const token = randomUUID();
  const result = await store.client.query(`UPDATE runs SET status='running',started_at=now(),worker_id=$2,lease_token=$3,
    execution_host=$4,heartbeat_at=now(),lease_expires_at=now()+$5*interval '1 millisecond',
    deadline_at=now()+$6*interval '1 millisecond' WHERE id=$1 AND session_id=$7 AND status='queued' AND NOT cancel_requested RETURNING *`,
  [id, worker, token, host, leaseMs, store.state.model.timeoutMs, store.state.id]);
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
      const result = await client.query(`UPDATE runs SET status=$3,ended_at=now(),error=$4,lease_expires_at=NULL
        WHERE id=$1 AND lease_token=$2 AND status='running' AND lease_expires_at>clock_timestamp() RETURNING id`, [id, token, status, error ?? null]);
      if (!result.rowCount) return false;
      await client.query("INSERT INTO events(run_id,type,payload) VALUES($1,'run.finished',$2)", [id, { type: "run.finished", status, ...(error ? { error } : {}) }]);
      return true;
    });
  } finally { client.release(); }
}
