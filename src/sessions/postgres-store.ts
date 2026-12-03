// Implements session persistence with PostgreSQL metadata and immutable S3 objects, using only disposable local archive caches.
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { PoolClient } from "pg";
import { transaction } from "../db/database.js";
import { HttpError, Repository } from "../db/repository.js";
import { ObjectStorage } from "../storage/s3.js";
import { fileHash, type Checkpoint, type SavedState, type SessionPersistence } from "./store.js";

export class PostgresSessionStore implements SessionPersistence {
  private closed = false;
  private lost = false;
  private disconnected = () => { this.lost = true; };
  private constructor(readonly repository: Repository, readonly objects: ObjectStorage,
    readonly client: PoolClient, readonly directory: string, public state: SavedState) {
    client.on("error", this.disconnected);
    client.on("end", this.disconnected);
  }
  static async open(repository: Repository, objects: ObjectStorage, id: string, owner: string, includeDeleted = false) {
    await repository.session(id, owner, includeDeleted);
    const client = await repository.pool.connect();
    let acquired = false;
    let directory: string | undefined;
    try {
      acquired = Boolean((await client.query("SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS acquired", [id])).rows[0]?.acquired);
      if (!acquired) throw new HttpError(409, "Session is already in use.");
      const row = (await client.query("SELECT * FROM sessions WHERE id=$1 AND owner_id=$2 AND ($3 OR status!='deleted')", [id, owner, includeDeleted])).rows[0];
      if (!row) throw new HttpError(404, "Session not found.");
      const checkpoint = row.checkpoint_id ? (await client.query("SELECT * FROM checkpoints WHERE id=$1 AND session_id=$2", [row.checkpoint_id, id])).rows[0] : undefined;
      const run = (await client.query("SELECT * FROM runs WHERE session_id=$1 ORDER BY created_at DESC LIMIT 1", [id])).rows[0];
      const state: SavedState = { version: 1, id, createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(),
        model: row.model_config, ...(row.recovery ? { recovery: row.recovery } : {}),
        ...(checkpoint ? { checkpoint: { id: checkpoint.id, createdAt: checkpoint.created_at.toISOString(), reason: checkpoint.reason,
          workspaceHash: checkpoint.workspace_hash, historyHash: checkpoint.history_hash } } : {}),
        ...(run ? { lastRun: { id: run.id, instruction: run.instruction, status: run.status,
          startedAt: (run.started_at ?? run.created_at).toISOString(), ...(run.ended_at ? { endedAt: run.ended_at.toISOString() } : {}),
          ...(run.error ? { error: run.error } : {}) } } : {}),
      };
      directory = await mkdtemp(join(tmpdir(), "zuse-object-cache-"));
      return new PostgresSessionStore(repository, objects, client, directory, state);
    } catch (error) {
      if (acquired) await client.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", [id]).catch(() => {});
      client.release(); if (directory) await rm(directory, { recursive: true, force: true }); throw error;
    }
  }
  assertOwned() { if (this.closed || this.lost) throw new Error("PostgreSQL session lock was lost or closed; execution cannot continue."); }
  async save() {
    this.assertOwned();
    await transaction(this.client, async () => {
      const result = await this.client.query("UPDATE sessions SET recovery=$2,updated_at=now() WHERE id=$1 AND status!='deleted' RETURNING id", [this.state.id, this.state.recovery ?? null]);
      if (!result.rowCount) throw new Error("Session is no longer writable.");
      const run = this.state.lastRun;
      if (run) {
        const updated = await this.client.query(`INSERT INTO runs(id,session_id,instruction,status,started_at,ended_at,error)
          VALUES($1,$2,$3,$4,CASE WHEN $4='queued' THEN NULL ELSE $5::timestamptz END,$6,$7)
          ON CONFLICT(id) DO UPDATE SET status=EXCLUDED.status,started_at=COALESCE(runs.started_at,EXCLUDED.started_at),
            ended_at=EXCLUDED.ended_at,error=EXCLUDED.error
          WHERE runs.session_id=EXCLUDED.session_id AND (runs.status IN ('queued','running') OR runs.status=EXCLUDED.status) RETURNING id`,
        [run.id, this.state.id, run.instruction ?? "Legacy instruction", run.status, run.startedAt, run.endedAt ?? null, run.error ?? null]);
        if (!updated.rowCount) throw new Error("Run has already reached a different terminal state.");
      }
    });
    this.state.updatedAt = new Date().toISOString();
  }
  async queue(instruction: string) {
    this.assertOwned();
    const active = await this.client.query("SELECT id FROM runs WHERE session_id=$1 AND status IN ('queued','running')", [this.state.id]);
    if (active.rowCount) throw new HttpError(409, "An active run already exists.");
    this.state.lastRun = { id: randomUUID(), instruction, status: "queued", startedAt: new Date().toISOString() };
    await this.save();
    return this.state.lastRun.id;
  }
  private prefix() { return `sessions/${this.state.id}/`; }
  async commit(history: string, reason: string, saveWorkspace: (path: string) => Promise<void>): Promise<Checkpoint> {
    this.assertOwned();
    const id = randomUUID();
    const file = join(this.directory, `${id}.tar`);
    const workspaceKey = `${this.prefix()}checkpoints/${id}/workspace.tar`;
    const historyKey = `${this.prefix()}checkpoints/${id}/history.jsonl`;
    const uploaded: string[] = [];
    let published = false;
    let publicationAttempted = false;
    try {
      await saveWorkspace(file);
      const checkpoint: Checkpoint = { id, reason, createdAt: new Date().toISOString(), workspaceHash: await fileHash(file),
        historyHash: createHash("sha256").update(history).digest("hex") };
      await this.objects.putFile(workspaceKey, file); uploaded.push(workspaceKey);
      await this.objects.putText(historyKey, history); uploaded.push(historyKey);
      this.assertOwned();
      publicationAttempted = true;
      await transaction(this.client, async () => {
        await this.client.query("INSERT INTO checkpoints(id,session_id,reason,workspace_key,history_key,workspace_hash,history_hash,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
          [id, this.state.id, reason, workspaceKey, historyKey, checkpoint.workspaceHash, checkpoint.historyHash, checkpoint.createdAt]);
        const changed = await this.client.query("UPDATE sessions SET checkpoint_id=$2,status='ready',updated_at=now() WHERE id=$1 AND status!='deleted' RETURNING id", [this.state.id, id]);
        if (!changed.rowCount) throw new Error("Session was deleted before checkpoint publication.");
      });
      published = true; this.state.checkpoint = checkpoint; return checkpoint;
    } finally {
      await rm(file, { force: true });
      // A lost COMMIT response is ambiguous: retain the objects rather than risk deleting a published checkpoint.
      if (!published && !publicationAttempted) await this.objects.remove(uploaded).catch(() => {});
    }
  }
  async committed() {
    this.assertOwned();
    if (!this.state.checkpoint) throw new Error("Session has no committed checkpoint.");
    const id = this.state.checkpoint.id;
    const row = (await this.client.query("SELECT * FROM checkpoints WHERE id=$1 AND session_id=$2", [id, this.state.id])).rows[0];
    if (!row) throw new Error("Checkpoint record is missing.");
    const archive = join(this.directory, `${id}-${randomUUID()}.tar`);
    try {
      await this.objects.download(row.workspace_key, archive);
      const history = await this.objects.text(row.history_key);
      if (await fileHash(archive) !== row.workspace_hash || createHash("sha256").update(history).digest("hex") !== row.history_hash) {
        throw new Error("Checkpoint integrity check failed; no files or commands were restored.");
      }
      return { archive, history, checkpoint: this.state.checkpoint };
    } catch (error) { await rm(archive, { force: true }); throw error; }
  }
  async writeRunHistory(history: string) {
    this.assertOwned();
    const run = this.state.lastRun;
    if (!run) return;
    const key = `${this.prefix()}runs/${run.id}/${randomUUID()}.jsonl`;
    await this.objects.putText(key, history);
    const result = await this.client.query("UPDATE runs SET history_key=$3,history_hash=$4 WHERE id=$1 AND session_id=$2 RETURNING id", [run.id, this.state.id, key, createHash("sha256").update(history).digest("hex")]);
    // Retain uploaded objects on ambiguous database failure; object GC is a later concern.
    if (!result.rowCount) throw new Error("Run disappeared before its history was saved.");
  }
  async readRunHistory(id: string) {
    this.assertOwned();
    const row = (await this.client.query("SELECT history_key,history_hash FROM runs WHERE id=$1 AND session_id=$2", [id, this.state.id])).rows[0];
    if (!row?.history_key) return undefined;
    const history = await this.objects.text(row.history_key);
    if (createHash("sha256").update(history).digest("hex") !== row.history_hash) throw new Error("Run history integrity check failed.");
    return history;
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    let destroy = this.lost;
    try {
      if (!this.lost) await this.client.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", [this.state.id]);
    } catch (error) { destroy = true; throw error;
    } finally {
      this.client.off("error", this.disconnected); this.client.off("end", this.disconnected);
      this.client.release(destroy);
      await rm(this.directory, { recursive: true, force: true });
    }
  }
}
