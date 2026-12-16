// Queries owner-scoped session/run records and persists activity using parameterized PostgreSQL statements.
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { AgentConfig } from "../config.js";
import type { AgentEvent } from "../events.js";
import { transaction } from "./database.js";
import { lockQuota } from "../quotas/budgets.js";
import { quotaSettings } from "../quotas/config.js";
import type { RepositorySource } from "../github/repositories.js";

export class HttpError extends Error {
  constructor(readonly statusCode: number, message: string) { super(message); }
}
export class Repository {
  constructor(readonly pool: Pool) {}
  async user(id: string, subject = `development:${id}`) {
    await this.pool.query("INSERT INTO users(id,auth_subject) VALUES($1,$2) ON CONFLICT(id) DO NOTHING", [id, subject]);
  }
  async create(owner: string, workspace: string, title: string, config: Omit<AgentConfig, "apiKey"> & { apiKey?: string }, source?: RepositorySource) {
    const { apiKey: _key, ...model } = config;
    const client = await this.pool.connect();
    try { return await transaction(client, async () => {
      await lockQuota(client);
      const limits = quotaSettings();
      const count = (await client.query("SELECT count(*) FROM sessions WHERE owner_id=$1 AND status!='deleted'", [owner])).rows[0].count;
      if (Number(count) >= limits.savedWorkspaces) throw new HttpError(429, "Saved workspace allowance exhausted; delete an unused session.");
      const busy = (await client.query(`SELECT (SELECT count(*) FROM runs WHERE status='running')+
        (SELECT count(*) FROM sessions WHERE status='initializing')+
        2*(SELECT count(*) FROM review_builds WHERE active AND expires_at>clock_timestamp()) AS total`)).rows[0].total;
      if (Number(busy) >= limits.globalRuns) throw new HttpError(429, "Deployment sandbox capacity is busy; try again shortly.");
      const id = randomUUID();
      return (await client.query("INSERT INTO sessions(id,owner_id,title,workspace_ref,model_config,repository) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",
        [id, owner, title, workspace, model, source ? { ...source, taskBranch: `zuse/${id}` } : null])).rows[0];
    }); } finally { client.release(); }
  }
  async session(id: string, owner: string, includeDeleted = false) {
    const result = await this.pool.query("SELECT * FROM sessions WHERE id=$1 AND owner_id=$2 AND ($3 OR status!='deleted')", [id, owner, includeDeleted]);
    if (!result.rows[0]) throw new HttpError(404, "Session not found.");
    return result.rows[0];
  }
  async sessions(owner: string) {
    return (await this.pool.query(`SELECT s.*, (SELECT status FROM runs r WHERE r.session_id=s.id ORDER BY created_at DESC LIMIT 1) AS last_run_status
      FROM sessions s WHERE owner_id=$1 AND status!='deleted' ORDER BY updated_at DESC LIMIT 100`, [owner])).rows;
  }
  async rename(id: string, owner: string, title: string) {
    await this.session(id, owner);
    return (await this.pool.query("UPDATE sessions SET title=$3,updated_at=now() WHERE id=$1 AND owner_id=$2 AND status!='deleted' RETURNING *", [id, owner, title])).rows[0];
  }
  async run(id: string, owner: string) {
    const result = await this.pool.query("SELECT r.* FROM runs r JOIN sessions s ON s.id=r.session_id WHERE r.id=$1 AND s.owner_id=$2 AND s.status!='deleted'", [id, owner]);
    if (!result.rows[0]) throw new HttpError(404, "Run not found.");
    return result.rows[0];
  }
  async runs(session: string, owner: string, before?: string, limit = 100) {
    await this.session(session, owner);
    // Resolve the cursor in PostgreSQL to preserve timestamp precision and break ties by UUID.
    return (await this.pool.query(`SELECT r.*, q.question, a.answer FROM (
      SELECT * FROM runs WHERE session_id=$1 AND ($2::uuid IS NULL OR (created_at,id) <
        (SELECT created_at,id FROM runs WHERE session_id=$1 AND id=$2))
      ORDER BY created_at DESC,id DESC LIMIT $3
    ) r LEFT JOIN user_questions q ON q.run_id=r.id AND q.status NOT IN ('preparing','pending')
        LEFT JOIN user_questions a ON a.continuation_run_id=r.id
    ORDER BY r.created_at,r.id`, [session, before, limit])).rows;
  }
  async events(run: string, owner: string, after = 0) {
    await this.run(run, owner);
    return (await this.pool.query("SELECT sequence::text, type, payload, created_at FROM events WHERE run_id=$1 AND sequence>$2 ORDER BY sequence LIMIT 1000", [run, after])).rows;
  }
  async appendEvent(run: string, event: AgentEvent) {
    await this.pool.query("INSERT INTO events(run_id,type,payload) VALUES($1,$2,$3)", [run, event.type, event]);
  }
  async requestCancel(run: string, owner: string) {
    const client = await this.pool.connect();
    try {
      await transaction(client, async () => {
        const row = (await client.query("SELECT r.status FROM runs r JOIN sessions s ON s.id=r.session_id WHERE r.id=$1 AND s.owner_id=$2 AND s.status!='deleted' FOR UPDATE OF r", [run, owner])).rows[0];
        if (!row) throw new HttpError(404, "Run not found.");
        if (row.status === "queued" || row.status === "waiting_for_user") {
          await client.query("UPDATE runs SET status='cancelled',cancel_requested=true,ended_at=now() WHERE id=$1", [run]);
          // A cancelled question must never resume its frozen processes on a later run.
          if (row.status === "waiting_for_user") await client.query(
            "UPDATE sandbox_cache c SET checkpoint_id=NULL FROM runs r WHERE r.id=$1 AND c.session_id=r.session_id AND c.token=r.lease_token", [run]);
          await client.query("UPDATE user_questions SET status='cancelled' WHERE run_id=$1 AND status IN ('preparing','pending')", [run]);
          await client.query("INSERT INTO events(run_id,type,payload) VALUES($1,'run.finished',$2)", [run, { type: "run.finished", status: "cancelled" }]);
        } else if (row.status === "running") await client.query("UPDATE runs SET cancel_requested=true WHERE id=$1", [run]);
      });
    } finally { client.release(); }
  }
  async cancelled(run: string) {
    return Boolean((await this.pool.query("SELECT cancel_requested FROM runs WHERE id=$1", [run])).rows[0]?.cancel_requested);
  }
}
