// Handles owner-scoped API operations and durably submits runs without executing agent work in the API process. - the business logic layer between your API endpoints, database, Docker sandboxes, GitHub integration and background workers
import type { AgentConfig } from "../config.js";
import { submitRun } from "../jobs/runs.js";
import { transaction } from "../db/database.js";
import { HttpError, Repository } from "../db/repository.js";
import { ObjectStorage } from "../storage/s3.js";
import { finishDeletion } from "../storage/cleanup.js";
import { PostgresSessionStore } from "../sessions/postgres-store.js";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { DockerSandbox } from "../sandbox/docker.js";
import { GitHubRepositories, type RepositorySelection, type RepositorySource } from "../github/repositories.js";
import { withRepositoryArchive, importRepository, type ImportRepository } from "../github/checkout.js";
import { answerQuestion, sessionQuestions } from "../interactions/questions.js";
import { ReviewService } from "../review/service.js";
import { PublishingService } from "../publishing/service.js";

export class SessionService {
  private closing = false;
  readonly reviews: ReviewService;
  readonly publishing: PublishingService;
  constructor(readonly repository: Repository, readonly objects: ObjectStorage, private readonly modelSource: Omit<AgentConfig, "apiKey"> | (() => Omit<AgentConfig, "apiKey">),
    readonly workspaces: ReadonlyMap<string, string>, readonly github?: GitHubRepositories, private importer: ImportRepository = importRepository) {
    this.reviews = new ReviewService(repository, objects);
    this.publishing = new PublishingService(repository, this.reviews, github);
  }
  get model() {
    try { return typeof this.modelSource === "function" ? this.modelSource() : this.modelSource; }
    catch (error) { throw new HttpError(503, error instanceof Error ? error.message : "Model configuration is unavailable."); }
  }
  async create(owner: string, workspace: string, title: string) {
    if (this.closing) throw new HttpError(503, "Server is shutting down.");
    const path = this.workspaces.get(workspace);
    if (!path) throw new HttpError(400, "Unknown trusted development workspace.");
    const row = await this.repository.create(owner, workspace, title, this.model);
    return this.initialize(owner, row.id, () => DockerSandbox.create(path, { sessionId: row.id }));
  }
  async createRepository(owner: string, selection: RepositorySelection, title: string) {
    if (this.closing) throw new HttpError(503, "Server is shutting down.");
    if (!this.github) throw new HttpError(503, "GitHub integration is not configured.");
    const { source, token } = await this.github.select(owner, selection);
    const row = await this.repository.create(owner, `github:${source.fullName}`, title, this.model, source);
    return this.initialize(owner, row.id, () => withRepositoryArchive(row.repository as RepositorySource, token,
      (archive) => DockerSandbox.create(undefined, { sessionId: row.id, archive }), this.importer));
  }
  private async initialize(owner: string, id: string, provision: () => Promise<DockerSandbox>) {
    let store: PostgresSessionStore | undefined;
    let sandbox: DockerSandbox | undefined;
    try {
      store = await PostgresSessionStore.open(this.repository, this.objects, id, owner);
      const current = await this.repository.session(id, owner);
      if (current.checkpoint_id) {
        await store.committed();
        await store.client.query("UPDATE sessions SET status='ready' WHERE id=$1", [id]);
        return this.repository.session(id, owner);
      }
      // The advisory lock proves no importer still owns this session.
      await DockerSandbox.removeSessionContainer(id);
      await store.client.query("UPDATE sessions SET status='initializing',updated_at=now() WHERE id=$1", [id]);
      sandbox = await provision();
      const manager = SessionManager.inMemory(store.directory);
      const history = [manager.getHeader(), ...manager.getEntries()].map((entry) => JSON.stringify(entry)).join("\n") + "\n";
      await store.commit(history, "initial workspace import", (file) => sandbox!.checkpoint(file));
      return await this.repository.session(id, owner);
    } catch (error) {
      if (store) await store.client.query("UPDATE sessions SET status='failed',updated_at=now() WHERE id=$1 AND checkpoint_id IS NULL", [id]).catch(() => {});
      throw error;
    } finally {
      try { await sandbox?.dispose(); } finally { await store?.close(); }
    }
  }
  private async restoreInitialization(owner: string, row: Awaited<ReturnType<Repository["session"]>>) {
    if (row.repository) {
      if (!this.github) throw new HttpError(503, "GitHub integration is not configured.");
      const source = row.repository as RepositorySource;
      const { token } = await this.github.select(owner, { fullName: source.fullName, branch: source.baseBranch,
        ...(source.installationId ? { installationId: source.installationId } : {}) });
      return this.initialize(owner, row.id, () => withRepositoryArchive(source, token,
        (archive) => DockerSandbox.create(undefined, { sessionId: row.id, archive }), this.importer));
    }
    const path = this.workspaces.get(row.workspace_ref);
    if (!path) throw new HttpError(409, "The initial import was interrupted. Restore this session's trusted workspace alias to retry it.");
    return this.initialize(owner, row.id, () => DockerSandbox.create(path, { sessionId: row.id }));
  }
  async start(owner: string, id: string, instruction: string, requestId?: string) {
    if (this.closing) throw new HttpError(503, "Server is shutting down.");
    let row = await this.repository.session(id, owner);
    if (row.repository) {
      if (!this.github) throw new HttpError(503, "GitHub integration is not configured.");
      await this.github.recheck(owner, row.repository as RepositorySource);
    }
    if (row.status !== "ready") row = await this.restoreInitialization(owner, row);
    return submitRun(this.repository, owner, id, instruction, this.model, requestId);
  }
  async history(owner: string, id: string) {
    // Read-only history does not take the execution lock and can be inspected during a run.
    const row = await this.repository.session(id, owner);
    const run = (await this.repository.pool.query(`SELECT history_key,history_hash FROM runs WHERE session_id=$1 AND history_key IS NOT NULL
      AND ($2::timestamptz IS NULL OR created_at>$2) ORDER BY created_at DESC LIMIT 1`, [id, row.restored_at])).rows[0];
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
  questions(owner: string, session: string) { return sessionQuestions(this.repository, owner, session); }
  async answer(owner: string, question: string, answer: string) {
    if (this.closing) throw new HttpError(503, "Server is shutting down.");
    const row = (await this.repository.pool.query(`SELECT r.session_id FROM user_questions q JOIN runs r ON r.id=q.run_id JOIN sessions s ON s.id=r.session_id
      WHERE q.id=$1 AND s.owner_id=$2 AND s.status='ready'`, [question, owner])).rows[0];
    if (!row) throw new HttpError(404, "Question not found.");
    const session = await this.repository.session(row.session_id, owner);
    if (session.repository) {
      if (!this.github) throw new HttpError(503, "GitHub integration is not configured.");
      await this.github.recheck(owner, session.repository as RepositorySource);
    }
    return answerQuestion(this.repository, owner, question, answer, this.model);
  }
  async checkpoints(owner: string, id: string) {
    await this.repository.session(id, owner);
    return (await this.repository.pool.query("SELECT id,reason,created_at FROM checkpoints WHERE session_id=$1 ORDER BY created_at DESC,id DESC", [id])).rows;
  }
  async restore(owner: string, id: string, target: string, expected: string) {
    const session = await this.repository.session(id, owner);
    if (session.repository) {
      if (!this.github) throw new HttpError(503, "GitHub integration is not configured.");
      await this.github.recheck(owner, session.repository);
    }
    const store = await PostgresSessionStore.open(this.repository, this.objects, id, owner);
    try {
      if (store.state.checkpoint?.id !== expected) throw new HttpError(409, "Workspace changed. Refresh before restoring.");
      const found = await store.client.query("SELECT 1 FROM checkpoints WHERE session_id=$1 AND id=$2", [id, target]);
      if (!found.rowCount) throw new HttpError(404, "Checkpoint not found.");
      const { checkpoint } = await store.committed(target);
      await transaction(store.client, async () => {
        await store.client.query("SELECT id FROM sessions WHERE id=$1 FOR UPDATE", [id]);
        const busy = await store.client.query(`SELECT 1 FROM runs WHERE session_id=$1 AND status IN ('queued','running','waiting_for_user')
          UNION ALL SELECT 1 FROM publications WHERE session_id=$1 AND status IN ('queued','running')`, [id]);
        if (busy.rowCount) throw new HttpError(409, "Finish active work before restoring.");
        const changed = await store.client.query(`UPDATE sessions SET checkpoint_id=$2,restored_at=now(),updated_at=now(),recovery=$3
          WHERE id=$1 AND checkpoint_id=$4 AND status='ready'`, [id, target, `Restored files and agent context from ${checkpoint.createdAt}. The timeline still shows all runs.`, expected]);
        if (!changed.rowCount) throw new HttpError(409, "Workspace changed. Refresh before restoring.");
      });
    } finally { await store.close(); }
  }
  async remove(owner: string, id: string) {
    const store = await PostgresSessionStore.open(this.repository, this.objects, id, owner, true);
    id = store.state.id;
    try {
      await transaction(store.client, async () => {
        await store.client.query("SELECT id FROM sessions WHERE id=$1 FOR UPDATE", [id]);
        const active = await store.client.query("SELECT id FROM runs WHERE session_id=$1 AND status IN ('queued','running','waiting_for_user')", [id]);
        if (active.rowCount) throw new HttpError(409, "Cancel the active run before deleting its session.");
        if ((await store.client.query("SELECT 1 FROM publications WHERE session_id=$1 AND status IN ('queued','running')", [id])).rowCount)
          throw new HttpError(409, "Wait for approved publishing to finish before deleting this session.");
        await DockerSandbox.removeSessionContainer(id);
        await store.client.query("UPDATE sessions SET status='deleted',cleanup_completed_at=NULL,storage_checked_at=NULL,updated_at=now() WHERE id=$1", [id]);
      });
      try { await finishDeletion(store); return true; }
      catch { return false; } // The committed deletion is already queued for the worker.
    } finally { await store.close(); }
  }
  async close() { this.closing = true; }
}
