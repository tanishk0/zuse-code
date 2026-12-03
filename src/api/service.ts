// Executes API-requested runs in this process and persists state/events; durable queue delivery remains Phase 5.
import type { AgentConfig } from "../config.js";
import type { AgentEvent } from "../events.js";
import { HttpError, Repository } from "../db/repository.js";
import { ObjectStorage } from "../storage/s3.js";
import { PostgresSessionStore } from "../sessions/postgres-store.js";
import { SavedSession } from "../sessions/session.js";
import { DockerSandbox } from "../sandbox/docker.js";

export class SessionService {
  private tasks = new Map<string, { controller: AbortController; promise: Promise<void> }>();
  private closing = false;
  private admissions = 0;
  constructor(readonly repository: Repository, readonly objects: ObjectStorage, readonly model: AgentConfig,
    readonly workspaces: ReadonlyMap<string, string>) {}
  async create(owner: string, workspace: string, title: string) {
    if (this.closing) throw new HttpError(503, "Server is shutting down.");
    const path = this.workspaces.get(workspace);
    if (!path) throw new HttpError(400, "Unknown trusted workspace. GitHub repositories are added in Phase 7.");
    const row = await this.repository.create(owner, workspace, title, this.model);
    let store: PostgresSessionStore | undefined;
    let session: SavedSession | undefined;
    try {
      store = await PostgresSessionStore.open(this.repository, this.objects, row.id, owner);
      session = await SavedSession.create(this.model, path, { store });
      await session.close();
      return await this.repository.session(row.id, owner);
    } catch (error) {
      if (!session) await store?.close();
      await this.repository.pool.query("UPDATE sessions SET status='failed',updated_at=now() WHERE id=$1", [row.id]);
      throw error;
    }
  }
  async start(owner: string, id: string, instruction: string) {
    if (this.closing) throw new HttpError(503, "Server is shutting down.");
    if (this.admissions >= 4) throw new HttpError(429, "This API process is at its execution limit; retry later.");
    this.admissions++;
    let scheduled = false;
    try {
      const row = await this.repository.session(id, owner);
      if (row.status !== "ready") throw new HttpError(409, "Session is not ready to run.");
      const store = await PostgresSessionStore.open(this.repository, this.objects, id, owner);
      let runId: string;
      try { runId = await store.queue(instruction); }
      catch (error) { await store.close(); throw error; }
      const controller = new AbortController();
      // Tracked and drained on shutdown, but not a durable job.
      const promise = Promise.resolve().then(() => this.execute(store, runId, instruction, controller));
      this.tasks.set(runId, { controller, promise }); scheduled = true;
      void promise.finally(() => { this.tasks.delete(runId); this.admissions--; }).catch(() => {});
      return runId;
    } finally { if (!scheduled) this.admissions--; }
  }
  private async execute(store: PostgresSessionStore, run: string, instruction: string, controller: AbortController) {
    let session: SavedSession | undefined;
    let events: Promise<void> = Promise.resolve();
    let polling = false;
    const poll = setInterval(() => {
      if (polling) return;
      polling = true;
      void this.repository.cancelled(run).then((cancelled) => { if (cancelled) controller.abort(); })
        .catch(() => controller.abort()).finally(() => { polling = false; });
    }, 500);
    poll.unref();
    const append = (event: AgentEvent) => {
      events = events.then(() => this.repository.appendEvent(run, event));
      void events.catch(() => controller.abort());
    };
    try {
      session = await SavedSession.open(this.model, store.state.id, { store });
      if (await this.repository.cancelled(run)) controller.abort();
      await session.prompt(instruction, append, controller.signal, run);
      await events;
    } catch (error) {
      const message = error instanceof Error ? error.message.split(this.model.apiKey).join("[REDACTED]") : "Execution failed.";
      await this.repository.pool.query("UPDATE runs SET status='failed',ended_at=now(),error=$2 WHERE id=$1 AND status IN ('queued','running')", [run, message]);
      await events.catch(() => {});
      await this.repository.appendEvent(run, { type: "run.finished", status: "failed", error: message }).catch(() => {});
    } finally {
      clearInterval(poll);
      try { if (session) await session.close(); else await store.close(); }
      catch {
        // The saved-session layer retains unsaved containers and the previous checkpoint on cleanup failure.
        await this.repository.pool.query("UPDATE sessions SET recovery=$2 WHERE id=$1", [store.state.id,
          "Cleanup or checkpointing failed. The last committed checkpoint remains authoritative; inspect the session container before continuing."]).catch(() => {});
      }
    }
  }
  async history(owner: string, id: string) {
    // Read-only history does not take the execution lock and can be inspected during a run.
    const row = await this.repository.session(id, owner);
    const run = (await this.repository.pool.query("SELECT history_key,history_hash FROM runs WHERE session_id=$1 AND history_key IS NOT NULL ORDER BY created_at DESC LIMIT 1", [id])).rows[0];
    let key = run?.history_key;
    let hash = run?.history_hash;
    if (!key && row.checkpoint_id) {
      const checkpoint = (await this.repository.pool.query("SELECT history_key,history_hash FROM checkpoints WHERE id=$1 AND session_id=$2", [row.checkpoint_id, id])).rows[0];
      key = checkpoint?.history_key; hash = checkpoint?.history_hash;
    }
    if (!key) return [];
    const text = await this.objects.text(key);
    const { createHash } = await import("node:crypto");
    if (createHash("sha256").update(text).digest("hex") !== hash) throw new Error("History integrity check failed.");
    const { SessionManager, parseSessionEntries } = await import("@earendil-works/pi-coding-agent");
    return SessionManager.inMemory(process.cwd(), undefined, parseSessionEntries(text)).buildSessionContext().messages
      .filter((message) => "content" in message)
      .map((message) => {
        return { role: message.role, content: typeof message.content === "string" ? message.content : message.content.filter((part) => part.type === "text" || part.type === "toolCall") };
      });
  }
  async cancel(owner: string, run: string) {
    await this.repository.requestCancel(run, owner);
    this.tasks.get(run)?.controller.abort();
  }
  async remove(owner: string, id: string) {
    await this.repository.session(id, owner, true);
    const store = await PostgresSessionStore.open(this.repository, this.objects, id, owner, true);
    try {
      const active = await store.client.query("SELECT id FROM runs WHERE session_id=$1 AND status IN ('queued','running')", [id]);
      if (active.rowCount) throw new HttpError(409, "Cancel the active run before deleting its session.");
      await DockerSandbox.removeSessionContainer(id);
      await store.client.query("UPDATE sessions SET status='deleted',updated_at=now() WHERE id=$1", [id]);
      await this.objects.removeSession(id);
    } finally { await store.close(); }
  }
  async recover() {
    const active = await this.repository.pool.query("SELECT DISTINCT s.id,s.owner_id FROM sessions s JOIN runs r ON r.session_id=s.id WHERE r.status IN ('queued','running') AND s.status!='deleted'");
    for (const row of active.rows) {
      let store: PostgresSessionStore | undefined;
      try {
        store = await PostgresSessionStore.open(this.repository, this.objects, row.id, row.owner_id);
        await store.committed();
        await DockerSandbox.removeSessionContainer(row.id);
        if (store.state.lastRun) {
          store.state.lastRun.status = "failed"; store.state.lastRun.endedAt = new Date().toISOString();
          store.state.lastRun.error = "API process stopped before execution completed; no commands were replayed.";
          store.state.recovery = "Previous execution was interrupted. The next instruction restores the last committed workspace and Pi context; later edits may be lost.";
          await store.save();
        }
      } catch (error) { if (!(error instanceof HttpError && error.statusCode === 409)) throw error; }
      finally { await store?.close(); }
    }
  }
  async close() {
    this.closing = true;
    for (const task of this.tasks.values()) task.controller.abort();
    await Promise.allSettled([...this.tasks.values()].map((task) => task.promise));
  }
  async waitForRuns() { await Promise.allSettled([...this.tasks.values()].map((task) => task.promise)); }
}
