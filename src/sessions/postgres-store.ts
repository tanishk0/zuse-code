// Implements session persistence with PostgreSQL metadata and immutable S3 objects, using only disposable local archive caches.
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { PoolClient } from "pg";
import { transaction } from "../db/database.js";
import { HttpError, Repository } from "../db/repository.js";
import { ObjectStorage } from "../storage/s3.js";
import { fileHash, type Checkpoint, type HistoryEntry, type SavedState, type SessionPersistence } from "./store.js";
import { appendHistory, extendHistory, readHistory, type HistoryCursor } from "./history.js";
import { Budgets, lockQuota } from "../quotas/budgets.js";
import { WorkspaceBundles } from "./bundles.js";
import { NOTES, readNotes, type Notes } from "../context/memory.js";

export class PostgresSessionStore implements SessionPersistence {
  private readonly bundles: WorkspaceBundles;
  private closed = false;
  private lost = false;
  private disconnected = () => { this.lost = true; };
  private fence?: { runId: string; token: string };
  private fencedOut = false;
  private constructor(readonly repository: Repository, readonly objects: ObjectStorage,
    readonly client: PoolClient, readonly directory: string, public state: SavedState) {
    this.bundles = new WorkspaceBundles(directory);
    client.on("error", this.disconnected);
    client.on("end", this.disconnected);
  }
  static async open(repository: Repository, objects: ObjectStorage, id: string, owner: string, includeDeleted = false) {
    id = (await repository.session(id, owner, includeDeleted)).id;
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
  assertOwned() { if (this.closed || this.lost || this.fencedOut) throw new Error("PostgreSQL lock or execution lease was lost; execution cannot continue."); }
  setFence(runId: string, token: string) { this.fence = { runId, token }; }
  fenceOut() { this.fencedOut = true; }
  async verifyFence() {
    this.assertOwned();
    if (!this.fence) {
      const managed = await this.client.query("SELECT id FROM runs WHERE session_id=$1 AND status='running' AND lease_token IS NOT NULL LIMIT 1", [this.state.id]);
      if (managed.rowCount) throw new Error("A worker-managed run requires its execution token; wait for worker recovery.");
      return;
    }
    const result = await this.client.query(`SELECT id FROM runs WHERE id=$1 AND session_id=$2 AND lease_token=$3
      AND status='running' AND lease_expires_at>clock_timestamp() FOR UPDATE`, [this.fence.runId, this.state.id, this.fence.token]);
    if (!result.rowCount) { this.fencedOut = true; throw new Error("Execution lease expired or belongs to another worker."); }
  }
  async save() {
    this.assertOwned();
    await transaction(this.client, async () => {
      await this.verifyFence();
      const result = await this.client.query("UPDATE sessions SET recovery=$2,model_config=$3,updated_at=now() WHERE id=$1 AND status!='deleted' RETURNING id", [this.state.id, this.state.recovery ?? null, this.state.model]);
      if (!result.rowCount) throw new Error("Session is no longer writable.");
      const run = this.state.lastRun;
      if (run) {
        if (this.fence && run.id !== this.fence.runId) throw new Error("Execution cannot write another run.");
        // Workers publish terminal state only after sandbox cleanup, using the fenced finalization transaction.
        const deferred = this.fence && !["queued", "running"].includes(run.status);
        const updated = await this.client.query(`INSERT INTO runs(id,session_id,instruction,status,started_at,ended_at,error)
          VALUES($1,$2,$3,$4,CASE WHEN $4='queued' THEN NULL ELSE $5::timestamptz END,$6,$7)
          ON CONFLICT(id) DO UPDATE SET status=EXCLUDED.status,started_at=COALESCE(runs.started_at,EXCLUDED.started_at),
            ended_at=EXCLUDED.ended_at,error=EXCLUDED.error
          WHERE runs.session_id=EXCLUDED.session_id AND (runs.status IN ('queued','running') OR runs.status=EXCLUDED.status) RETURNING id`,
        [run.id, this.state.id, run.instruction ?? "Legacy instruction", deferred ? "running" : run.status, run.startedAt, deferred ? null : run.endedAt ?? null, deferred ? null : run.error ?? null]);
        if (!updated.rowCount) throw new Error("Run has already reached a different terminal state.");
      }
    });
    this.state.updatedAt = new Date().toISOString();
  }
  private history?: HistoryCursor;
  async projectNotes(): Promise<Notes> {
    this.assertOwned();
    // Use only current checkpoint pointers from other ready sessions in the same project.
    const result = await this.client.query(`SELECT e.entry FROM sessions target
      JOIN sessions s ON s.owner_id=target.owner_id AND s.id<>target.id AND s.status='ready'
        AND ((s.repository IS NULL AND target.repository IS NULL AND s.workspace_ref=target.workspace_ref)
          OR (s.repository->>'repoId'=target.repository->>'repoId'))
      JOIN checkpoints c ON c.session_id=s.id AND c.id=s.checkpoint_id
      JOIN session_entries e ON e.session_id=s.id AND e.head=c.notes_head
      WHERE target.id=$1 AND target.status='ready'
      ORDER BY c.created_at DESC LIMIT 16`, [this.state.id]);
    const notes: Notes = {};
    for (const row of result.rows.reverse()) {
      const entry = JSON.parse(row.entry);
      if (entry.type === "custom" && entry.customType === NOTES) Object.assign(notes, readNotes(entry.data));
    }
    return notes;
  }
  async commit(entries: HistoryEntry[], reason: string, saveWorkspace: (path: string) => Promise<void>, dirty = true, notesHead?: string): Promise<Checkpoint> {
    await this.verifyFence();
    const previous = this.state.checkpoint;
    const id = randomUUID();
    const file = join(this.directory, id + ".tar");
    const { next, digest, rows } = extendHistory(this.history, entries);
    let workspaceKey: string | undefined, bundleHash: string | undefined, gitCommit: string | undefined;
    let publicationAttempted = false;
    try {
      if (dirty || !previous) await saveWorkspace(file);
      const workspaceHash = dirty || !previous ? await fileHash(file) : previous.workspaceHash;
      const reuse = previous && previous.workspaceHash === workspaceHash;
      if (reuse && previous.historyHash === digest) return previous;
      const base = previous && await this.workspace(previous.id);
      let parent = base?.id;
      if (!reuse) {
        const chain = base?.bundle_hash ? await this.bundleChain(base.id) : [];
        if (chain.length && !this.bundles.has(base.id))
          await this.bundles.load(chain, (key, path) => this.objects.download(key, path));
        const { bundle, parent: bundleParent } = await this.bundles.save(id, file, chain.map(row => row.id));
        parent = bundleParent;
        gitCommit = this.bundles.commitId(id);
        bundleHash = await fileHash(bundle);
        workspaceKey = `sessions/${this.state.id}/checkpoints/${id}/workspace.bundle`;
        await new Budgets(this.repository.pool).storage(this.client, this.state.id, workspaceKey, (await stat(bundle)).size);
        await this.objects.putFile(workspaceKey, bundle);
      }
      const checkpoint = { id, reason, createdAt: new Date().toISOString(), workspaceHash, historyHash: digest };
      publicationAttempted = true;
      await transaction(this.client, async () => {
        await lockQuota(this.client);
        await this.verifyFence();
        await appendHistory(this.client, this.state.id, rows);
        await this.client.query(`INSERT INTO checkpoints(id,session_id,reason,workspace_key,workspace_hash,history_hash,created_at,parent_id,bundle_hash,git_commit,history_head,notes_head)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [id, this.state.id, reason, workspaceKey, workspaceHash, digest, checkpoint.createdAt, parent, bundleHash, gitCommit ?? base?.git_commit, next.head, notesHead ?? null]);
        const changed = await this.client.query("UPDATE sessions SET checkpoint_id=$2,status='ready',updated_at=now() WHERE id=$1 AND status!='deleted' RETURNING id", [this.state.id, id]);
        if (!changed.rowCount) throw new Error("Session was deleted before checkpoint publication.");
      });
      this.history = next;
      this.state.checkpoint = checkpoint;
      return checkpoint;
    } finally {
      await rm(file, { force: true });
      await rm(join(this.directory, id + ".bundle"), { force: true });
      // An ambiguous COMMIT must never delete a possibly published object.
      if (workspaceKey && !publicationAttempted) await this.objects.remove([workspaceKey]).catch(() => {});
    }
  }
  private async workspace(id: string) {
    const result = await this.client.query(`SELECT w.* FROM checkpoints c JOIN checkpoints w
      ON w.session_id=c.session_id AND w.id=CASE WHEN c.workspace_key IS NULL THEN c.parent_id ELSE c.id END
      WHERE c.session_id=$1 AND c.id=$2`, [this.state.id, id]);
    if (!result.rowCount) throw new Error("Checkpoint workspace is missing.");
    return result.rows[0];
  }
  private async bundleChain(id: string) {
    const chain = await this.client.query(`WITH RECURSIVE chain AS (
      SELECT id,parent_id,workspace_key,bundle_hash,0 AS depth FROM checkpoints WHERE session_id=$1 AND id=$2 AND bundle_hash IS NOT NULL
      UNION ALL SELECT c.id,c.parent_id,c.workspace_key,c.bundle_hash,p.depth+1 FROM checkpoints c
      JOIN chain p ON c.id=p.parent_id WHERE c.session_id=$1
    ) SELECT * FROM chain ORDER BY depth DESC`, [this.state.id, id]);
    return chain.rows;
  }
  async committed(id = this.state.checkpoint?.id) {
    const saved = await this.resume(id);
    return { ...saved, archive: await saved.archive() };
  }
  // Always verify history. A matching warm sandbox needs no tar reconstruction.
  async resume(id = this.state.checkpoint?.id) {
    this.assertOwned();
    if (!id) throw new Error("Session has no committed checkpoint.");
    const row = (await this.client.query("SELECT * FROM checkpoints WHERE id=$1 AND session_id=$2", [id, this.state.id])).rows[0];
    if (!row) throw new Error("Checkpoint record is missing.");
    const { text: history, cursor } = await readHistory(this.client, this.objects, this.state.id, row);
    if (id === this.state.checkpoint?.id) this.history = cursor;
    const checkpoint: Checkpoint = { id: row.id, createdAt: row.created_at.toISOString(), reason: row.reason,
      workspaceHash: row.workspace_hash, historyHash: row.history_hash };
    return { history, checkpoint, archive: () => this.restoreArchive(checkpoint) };
  }
  private async restoreArchive({ id, workspaceHash }: Checkpoint) {
    this.assertOwned();
    const archive = join(this.directory, `${id}-${randomUUID()}.tar`);
    try {
      const workspace = await this.workspace(id);
      if (workspace.bundle_hash) {
        if (!this.bundles.has(workspace.id)) await this.bundles.load(await this.bundleChain(workspace.id), (key, file) => this.objects.download(key, file));
        if (workspace.git_commit && this.bundles.commitId(workspace.id) !== workspace.git_commit) throw new Error("Git checkpoint mismatch.");
        await this.bundles.extract(workspace.id, archive);
      } else await this.objects.download(workspace.workspace_key, archive);
      if (await fileHash(archive) !== workspaceHash) {
        throw new Error("Checkpoint integrity check failed; no files or commands were restored.");
      }
      return archive;
    } catch (error) { await rm(archive, { force: true }); throw error; }
  }
  async writeRunHistory(entries: HistoryEntry[]) {
    this.assertOwned();
    const run = this.state.lastRun;
    if (!run) return;
    if (this.fence && this.fence.runId !== run.id) throw new Error("Execution cannot write another run.");
    const { next, digest, rows } = extendHistory(this.history, entries);
    await transaction(this.client, async () => {
      await lockQuota(this.client);
      await this.verifyFence();
      await appendHistory(this.client, this.state.id, rows);
      const result = await this.client.query("UPDATE runs SET history_key=NULL,history_hash=$3,history_head=$4 WHERE id=$1 AND session_id=$2", [run.id, this.state.id, digest, next.head]);
      if (!result.rowCount) throw new Error("Run disappeared before its history was saved.");
    });
    this.history = next;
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
