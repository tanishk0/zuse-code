// Handles owner-scoped API operations and durably submits runs without executing agent work in the API process.
import type { AgentConfig } from "../config.js";
import { submitRun } from "../jobs/runs.js";
import { transaction } from "../db/database.js";
import { HttpError, Repository } from "../db/repository.js";
import { ObjectStorage } from "../storage/s3.js";
import { PostgresSessionStore } from "../sessions/postgres-store.js";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { DockerSandbox } from "../sandbox/docker.js";

export class SessionService {
  private closing = false;
  constructor(readonly repository: Repository, readonly objects: ObjectStorage, readonly model: Omit<AgentConfig, "apiKey">,
    readonly workspaces: ReadonlyMap<string, string>) {}
  async create(owner: string, workspace: string, title: string) {
    if (this.closing) throw new HttpError(503, "Server is shutting down.");
    const path = this.workspaces.get(workspace);
    if (!path) throw new HttpError(400, "Unknown trusted workspace. GitHub repositories are added in Phase 7.");
    const row = await this.repository.create(owner, workspace, title, this.model);
    let store: PostgresSessionStore | undefined;
    let sandbox: DockerSandbox | undefined;
    try {
      store = await PostgresSessionStore.open(this.repository, this.objects, row.id, owner);
      sandbox = await DockerSandbox.create(path, { sessionId: row.id });
      const manager = SessionManager.inMemory(store.directory);
      const history = [manager.getHeader(), ...manager.getEntries()].map((entry) => JSON.stringify(entry)).join("\n") + "\n";
      await store.commit(history, "initial workspace import", (file) => sandbox!.checkpoint(file));
      await sandbox.dispose(); await store.close();
      return await this.repository.session(row.id, owner);
    } catch (error) {
      try { await sandbox?.dispose(); } finally { await store?.close(); }
      await this.repository.pool.query("UPDATE sessions SET status='failed',updated_at=now() WHERE id=$1", [row.id]);
      throw error;
    }
  }
  async start(owner: string, id: string, instruction: string) {
    if (this.closing) throw new HttpError(503, "Server is shutting down.");
    return submitRun(this.repository, owner, id, instruction);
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
  }
  async remove(owner: string, id: string) {
    await this.repository.session(id, owner, true);
    const store = await PostgresSessionStore.open(this.repository, this.objects, id, owner, true);
    try {
      await transaction(store.client, async () => {
        await store.client.query("SELECT id FROM sessions WHERE id=$1 FOR UPDATE", [id]);
        const active = await store.client.query("SELECT id FROM runs WHERE session_id=$1 AND status IN ('queued','running')", [id]);
        if (active.rowCount) throw new HttpError(409, "Cancel the active run before deleting its session.");
        await DockerSandbox.removeSessionContainer(id);
        await store.client.query("UPDATE sessions SET status='deleted',updated_at=now() WHERE id=$1", [id]);
      });
      await this.objects.removeSession(id);
      await this.repository.pool.query("DELETE FROM stored_objects WHERE session_id=$1", [id]);
    } finally { await store.close(); }
  }
  async close() { this.closing = true; }
}
