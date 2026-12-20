// Executes claimed BullMQ deliveries with database leases, fenced checkpoints, cancellation and safe crash reconciliation.
import { randomUUID } from "node:crypto";
import { Worker } from "bullmq";
import type { AgentConfig } from "../config.js";
import type { AgentEvent, RunStatus } from "../events.js";
import { transaction } from "../db/database.js";
import { HttpError, Repository } from "../db/repository.js";
import { PostgresSessionStore } from "../sessions/postgres-store.js";
import { canPark, SavedSession } from "../sessions/session.js";
import { SandboxCache, sweepSandboxes } from "../sandbox/cache.js";
import { DockerSandbox } from "../sandbox/docker.js";
import { ObjectStorage } from "../storage/s3.js";
import { cleanStorage } from "../storage/cleanup.js";
import { type JobSettings, redisOptions } from "./config.js";
import { RunQueue } from "./queue.js";
import { appendFencedEvent, claimRun, finishRun, renewRun } from "./runs.js";
import { Budgets } from "../quotas/budgets.js";
import { modelGateway } from "../quotas/gateway.js";
import type { GitHubRepositories, RepositorySource } from "../github/repositories.js";
import { pullRequestDraft, trustedTools } from "../tools/trusted.js";
import { WebService } from "../web/service.js";
import { workerHealthKey } from "./health.js";
import { databaseFailure, monitorLease } from "./heartbeat.js";

export class AgentWorker {
  readonly id = randomUUID();
  readonly transport: RunQueue;
  readonly worker: Worker;
  private maintenance?: ReturnType<typeof setInterval>;
  private maintaining = false;
  private cleanup?: Promise<void>;
  private nextCleanup = 0;
  private controllers = new Map<string, AbortController>();
  private closing = false;
  private broker?: Promise<void>;
  constructor(readonly repository: Repository, readonly objects: ObjectStorage, private readonly modelSource: AgentConfig | (() => AgentConfig),
    readonly settings: JobSettings, private notice: (message: string) => void = () => {}, private github?: GitHubRepositories, private web = new WebService()) {
    this.transport = new RunQueue(repository, settings);
    this.worker = new Worker("runs", async (job) => {
      if (typeof job.data?.runId !== "string" || !/^[0-9a-f-]{36}$/.test(job.data.runId)) return;
      await this.execute(job.data.runId);
    }, { prefix: settings.prefix, connection: redisOptions(settings.redisUrl, true), autorun: false,
      concurrency: settings.concurrency, lockDuration: settings.lockDuration, stalledInterval: settings.stalledInterval });
    this.worker.on("error", () => this.notice("Worker Redis connection unavailable; database state is retained."));
    this.worker.on("failed", () => { /* Safe pre-claim retries remain queued in PostgreSQL. */ });
  }
  get model() { return typeof this.modelSource === "function" ? this.modelSource() : this.modelSource; }
  async start() {
    await this.worker.waitUntilReady();
    this.broker = this.runBroker();
    await this.tick();
    this.maintenance = setInterval(() => { void this.tick().catch(() => this.notice("Worker maintenance failed; retry pending.")); }, this.settings.pollMs);
    this.maintenance.unref();
    return this;
  }
  private async runBroker() {
    while (!this.closing) {
      try { await this.worker.run(); }
      catch { if (!this.closing) this.notice("Worker broker loop stopped; reconnecting."); }
      if (!this.closing) await new Promise((accept) => setTimeout(accept, 1000));
    }
  }
  async tick() {
    if (this.maintaining || this.closing) return;
    this.maintaining = true;
    try {
      await this.reconcile(); await this.transport.publishOnce();
      if (!this.cleanup && Date.now() >= this.nextCleanup) {
        this.nextCleanup = Date.now() + 30000;
        this.cleanup = cleanStorage(this.repository, this.objects, this.notice)
          .then(() => sweepSandboxes(this.repository.pool, this.settings.executionHost))
          .catch(() => this.notice("Storage maintenance failed. Will retry."))
          .finally(() => { this.cleanup = undefined; });
      }
      if (this.worker.isRunning()) await (await this.transport.queue.getBackend().client).set(workerHealthKey(this.transport), this.id, { PX: 15000 });
    }
    finally { this.maintaining = false; }
  }
  async reconcile() {
    // Initial imports hold the same advisory lock as runs. Free abandoned capacity;
    // the next instruction can retry import into this same session ID.
    const imports = await this.repository.pool.query("SELECT id,owner_id FROM sessions WHERE status='initializing' AND updated_at<now()-interval '2 minutes' LIMIT 32");
    for (const row of imports.rows) {
      let store: PostgresSessionStore | undefined;
      try {
        store = await PostgresSessionStore.open(this.repository, this.objects, row.id, row.owner_id);
        await DockerSandbox.removeSessionContainer(row.id);
        await store.client.query("UPDATE sessions SET status='failed',recovery='Initial import was interrupted; send an instruction to retry in this session.',updated_at=now() WHERE id=$1 AND status='initializing' AND checkpoint_id IS NULL", [row.id]);
      } catch (error) {
        if (!(error instanceof HttpError && error.statusCode === 409)) this.notice("Initial import recovery pending; storage or Docker is unavailable.");
      } finally { await store?.close(); }
    }
    const expired = await this.repository.pool.query(`SELECT r.*,s.owner_id FROM runs r JOIN sessions s ON s.id=r.session_id
      WHERE r.status='running' AND r.lease_token IS NOT NULL AND r.lease_expires_at<clock_timestamp()
      AND r.execution_host=$1 AND s.status!='deleted' LIMIT 32`, [this.settings.executionHost]);
    for (const row of expired.rows) {
      let store: PostgresSessionStore | undefined;
      try {
        store = await PostgresSessionStore.open(this.repository, this.objects, row.session_id, row.owner_id);
        await store.committed();
        // Free the session only after the exact abandoned attempt has been stopped.
        await DockerSandbox.removeSessionContainer(row.session_id, row.lease_token);
        await transaction(store.client, async () => {
          const changed = await store!.client.query(`UPDATE runs SET status='failed',ended_at=now(),lease_expires_at=NULL,
            compute_ms=LEAST(2147483647,GREATEST(0,ceil(extract(epoch FROM (clock_timestamp()-started_at))*1000)))::integer,
            error='Worker lease expired; interrupted execution was not replayed' WHERE id=$1 AND lease_token=$2
            AND status='running' AND lease_expires_at<clock_timestamp() RETURNING id`, [row.id, row.lease_token]);
          if (!changed.rowCount) return;
          await store!.client.query("UPDATE user_questions SET status='cancelled' WHERE run_id=$1 AND status='preparing'", [row.id]);
          await store!.client.query("UPDATE sessions SET recovery=$2 WHERE id=$1", [row.session_id,
            "A worker was interrupted. The next instruction restores the last committed workspace and Pi context. Later edits may be lost; the interrupted command was not replayed."]);
          await store!.client.query("INSERT INTO events(run_id,type,payload) VALUES($1,'run.finished',$2)", [row.id,
            { type: "run.finished", status: "failed", error: "Worker interrupted; no commands replayed." }]);
        });
      } catch (error) {
        if (!(error instanceof HttpError && error.statusCode === 409)) this.notice("Interrupted run remains blocked until checkpoint verification and sandbox termination succeed.");
      } finally { await store?.close(); }
    }
  }
  private async execute(id: string) {
    const row = (await this.repository.pool.query("SELECT r.*,s.owner_id,s.repository FROM runs r JOIN sessions s ON s.id=r.session_id WHERE r.id=$1 AND s.status!='deleted'", [id])).rows[0];
    if (!row || !["queued", "running"].includes(row.status)) return;
    if (this.closing || row.status === "running") throw new Error("Run cannot be claimed yet; safe retry pending.");
    const store = await PostgresSessionStore.open(this.repository, this.objects, row.session_id, row.owner_id);
    if (this.closing) { await store.close(); throw new Error("Worker is shutting down before execution claim."); }
    let claimed: Awaited<ReturnType<typeof claimRun>>;
    const claimedAt = performance.now();
    try { claimed = await claimRun(store, id, this.id, this.settings.executionHost, this.settings.leaseMs); }
    catch (error) { await store.close(); throw error; }
    if (!claimed) { await store.close(); return; }
    const token = claimed.lease_token as string;
    const controller = new AbortController(); this.controllers.set(id, controller);
    if (this.closing) controller.abort();
    let lost = false;
    let stopReason: RunStatus | undefined;
    let status: RunStatus = "failed";
    let failure: string | undefined;
    let selected: AgentConfig | undefined;
    let session: SavedSession | undefined;
    let closingStore = false;
    let events: Promise<void> = Promise.resolve();
    const stop = (reason: RunStatus) => { stopReason ??= reason; controller.abort(); };
    const notice = (message: string) => this.notice(`Run ${id}: ${message}`);
    const stopHeartbeat = monitorLease({
      claimedAt, leaseMs: this.settings.leaseMs, notice,
      assertOwned: () => { if (!closingStore) store.assertOwned(); },
      renew: () => renewRun(this.repository, id, token, this.settings.leaseMs),
      cancel: () => stop("cancelled"),
      lose: reason => {
        lost = true;
        notice(reason);
        store.fenceOut();
        stop("failed");
      },
    });
    const append = (event: AgentEvent) => {
      if (event.type === "run.finished") { failure ??= event.error; return; }
      events = events.then(() => appendFencedEvent(this.repository, id, token, event));
      void events.catch(error => {
        if (stopReason) return;
        failure = "Run event persistence failed (" + databaseFailure(error).reason + ").";
        notice(failure);
        stop("failed");
      });
    };
    try {
      if (row.repository) {
        if (!this.github) throw new Error("GitHub access cannot be verified by this worker; configure the GitHub integration.");
        await this.github.recheck(row.owner_id, row.repository as RepositorySource, controller.signal);
      }
      // Snapshot trusted deployment settings once. Rotation affects the next run, never an active one.
      selected = { ...this.model };
      const trusted = trustedTools(this.repository, id, token, this.web, (file, bytes) => session!.saveAsset(file, bytes), controller.signal);
      if (row.repository?.taskBranch) {
        const head = await store.client.query("SELECT pr_url FROM publication_heads WHERE session_id=$1", [row.session_id]);
        trusted.tools.push(pullRequestDraft(row.repository, head.rows[0]?.pr_url));
      }
      const budgets = new Budgets(this.repository.pool);
      const limits = budgets.limits;
      const contextWindow = Math.min(selected.contextWindow, 32768);
      const maxTokens = Math.min(selected.maxTokens, 1000);
      // Every in-flight request reserves its entire context window.
      const parallel = Math.min(limits.providerConcurrency, Math.max(1, Math.floor(Math.min(limits.hourlyTokens, limits.weeklyTokens) / contextWindow)));
      session = await SavedSession.open({ ...selected, apiKey: "gateway-managed" }, row.session_id, {
        store, cache: new SandboxCache(store.client, this.settings.executionHost, row.session_id, token), executionToken: token, beforeTool: () => store.verifyFence(),
        delegation: { limit: limits.subagents, parallel, contextWindow, maxTokens,
          stream: modelGateway(budgets, { ...selected, contextWindow, maxTokens }, id, token) },
        modelStream: modelGateway(budgets, selected, id, token,
          text => append({ type: "model.retry", text })),
        trustedTools: trusted.tools, shouldPause: trusted.shouldPause, gateway: trusted.gateway,
        shared: await store.projectNotes(),
      });
      await DockerSandbox.removeSessionContainer(row.session_id); // Clean a legacy, unleased workspace only under its session lock.
      const images = row.image_count ? (await store.client.query("SELECT images FROM run_outbox WHERE run_id=$1", [id])).rows[0]?.images : undefined;
      if (row.image_count && images?.length !== row.image_count) throw new Error("Missing uploaded images.");
      status = await session.prompt(row.instruction, append, controller.signal, id, images);
      await events;
    } catch (error) {
      failure ??= error instanceof Error ? (selected?.apiKey ? error.message.split(selected.apiKey).join("[REDACTED]") : error.message) : "Worker execution failed.";
      status = "failed";
    } finally {
      let cleaned = false;
      closingStore = true;
      try {
        const park = canPark(status) && !lost && !stopReason && !controller.signal.aborted;
        if (session) await session.close(park); else await store.close();
        if (!park) await DockerSandbox.removeSessionContainer(row.session_id, token);
        cleaned = true;
      } catch {
        try { await DockerSandbox.removeSessionContainer(row.session_id, token); cleaned = true; }
        catch { this.notice("Sandbox cleanup unconfirmed; session remains blocked for reconciliation."); }
        failure ??= "Checkpoint or cleanup failed; latest committed checkpoint remains authoritative.";
        status = "failed";
      }
      await events.catch(() => {});
      stopHeartbeat();
      try {
        if (!lost && cleaned && !await finishRun(this.repository, id, token, stopReason ?? status, failure))
          notice("Run finalization rejected by the execution lease.");
      } finally {
        this.controllers.delete(id);
        await store.close().catch(() => {});
      }
    }
  }
  async close() {
    if (this.closing) return;
    this.closing = true; clearInterval(this.maintenance);
    for (const controller of this.controllers.values()) controller.abort();
    await this.worker.close();
    await this.broker;
    while (this.maintaining) await new Promise((accept) => setTimeout(accept, 25));
    await this.cleanup;
    await sweepSandboxes(this.repository.pool, this.settings.executionHost, 0)
      .catch(() => this.notice("Idle sandbox cleanup will retry on next startup."));
    await this.transport.close();
  }
}
