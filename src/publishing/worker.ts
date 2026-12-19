// Runs approved publishing through BullMQ with PostgreSQL fencing and reconciles remote branches/PRs before retrying mutations.
import { randomUUID } from "node:crypto";
import { Queue, Worker } from "bullmq";
import { HttpError, Repository } from "../db/repository.js";
import { transaction } from "../db/database.js";
import type { JobSettings } from "../jobs/config.js";
import { redisOptions } from "../jobs/config.js";
import { publishingHealthKey } from "../jobs/health.js";
import type { GitHubRepositories, RepositorySource } from "../github/repositories.js";
import type { ReviewService } from "../review/service.js";
import { canonical, digest } from "../review/digest.js";
import type { PublishPlan } from "../review/types.js";
import { PublishingGitHub } from "./github.js";

const sha = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
export class PublishingWorker {
  readonly queue: Queue; readonly worker: Worker;
  private timer?: ReturnType<typeof setInterval>; private ticking = false; private closing = false;
  private active = new Map<string, AbortController>();
  constructor(readonly repository: Repository, readonly reviews: ReviewService, readonly settings: JobSettings, private github?: GitHubRepositories) {
    this.queue = new Queue("publications", { prefix: settings.prefix, connection: redisOptions(settings.redisUrl), defaultJobOptions: {
      attempts: 10000, backoff: { type: "fixed", delay: 1000 }, removeOnComplete: { age: 86400, count: 1000 }, removeOnFail: { age: 86400 },
    } });
    this.worker = new Worker("publications", (job) => this.execute(String(job.data.id)), { prefix: settings.prefix, connection: redisOptions(settings.redisUrl, true), concurrency: 1, autorun: false });
    this.queue.on("error", () => console.warn("Publishing queue connection error."));
    this.worker.on("error", () => console.warn("Publishing worker connection error."));
  }
  async start() {
    await this.worker.waitUntilReady(); await this.tick();
    this.timer = setInterval(() => { void this.tick().catch(() => console.warn("Publishing maintenance failed. Retrying.")); }, this.settings.pollMs);
    this.timer.unref(); return this;
  }
  async tick() {
    if (this.ticking || this.closing) return; this.ticking = true;
    try {
      // BullMQ clears isRunning() when its consumer exits. Retry on the next maintenance tick.
      if (!this.worker.isRunning() && !this.worker.isPaused()) {
        void this.worker.run().catch(() => {
          if (!this.closing) console.warn("Publishing consumer stopped. Retrying.");
        });
      }
      const pending = await this.repository.pool.query(`SELECT id FROM publications WHERE approved_at IS NOT NULL AND
        ((status='queued' AND (retry_after IS NULL OR retry_after<=now())) OR (status='running' AND lease_expires_at<clock_timestamp())) ORDER BY checked_at NULLS FIRST,created_at LIMIT 16`);
      for (const row of pending.rows) {
        const previous = await this.queue.getJob(row.id);
        if (previous && ["completed", "failed"].includes(await previous.getState())) await previous.remove();
        await this.queue.add("publish", { id: row.id }, { jobId: row.id });
        await this.repository.pool.query("UPDATE publications SET checked_at=now() WHERE id=$1", [row.id]);
      }
      if (this.github && this.worker.isRunning() && !this.worker.isPaused() && !this.closing) {
        const redis = await this.queue.getBackend().client;
        await redis.set(publishingHealthKey(this.settings.prefix), "ready", { PX: 15000 });
      }
    } finally { this.ticking = false; }
  }
  private async execute(id: string) {
    if (!/^[0-9a-f-]{36}$/.test(id)) return;
    const row = (await this.repository.pool.query(`SELECT p.*,s.owner_id,s.repository AS source FROM publications p JOIN sessions s ON s.id=p.session_id WHERE p.id=$1 AND s.status!='deleted'`, [id])).rows[0];
    if (!row || !["queued", "running"].includes(row.status) || !row.approved_at) return;
    const client = await this.repository.pool.connect(); let locked = false, token: string | undefined;
    const controller = new AbortController(); this.active.set(id, controller);
    const disconnected = () => controller.abort(); client.on("error", disconnected); client.on("end", disconnected);
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    try {
      locked = (await client.query("SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked", [`publishing:${row.session_id}`])).rows[0].locked;
      if (!locked || this.closing) throw new Error("Publication is already being reconciled; retry pending.");
      token = randomUUID();
      const claim = await client.query(`UPDATE publications SET status='running',lease_token=$2,lease_expires_at=now()+interval '30 seconds',attempts=attempts+1,error=NULL
        WHERE id=$1 AND approved_at IS NOT NULL AND ((status='queued' AND (retry_after IS NULL OR retry_after<=now())) OR (status='running' AND lease_expires_at<clock_timestamp())) RETURNING *`, [id, token]);
      if (!claim.rowCount) return;
      Object.assign(row, claim.rows[0]);
      await client.query("INSERT INTO publication_events(publication_id,type,payload) VALUES($1,'publish.started',$2)", [id, { attempt: row.attempts }]);
      let renewing = false;
      heartbeat = setInterval(() => {
        if (renewing) return; renewing = true;
        void this.repository.pool.query("UPDATE publications SET lease_expires_at=now()+interval '30 seconds' WHERE id=$1 AND lease_token=$2 AND status='running' AND lease_expires_at>clock_timestamp() RETURNING id", [id, token])
          .then((result) => { if (!result.rowCount) controller.abort(); }).catch(() => controller.abort()).finally(() => { renewing = false; });
      }, 2000);
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(180000)]);
      const guard = async () => {
        signal.throwIfAborted();
        const owned = await client.query("SELECT id FROM publications WHERE id=$1 AND lease_token=$2 AND status='running' AND lease_expires_at>clock_timestamp()", [id, token]);
        if (!owned.rowCount) throw new Error("Publishing lease was lost.");
      };
      const save = async (sql: string, values: unknown[]) => { await guard(); const result = await client.query(sql, values); if (!result.rowCount) throw new Error("Publishing progress could not be saved."); };
      if (!this.github) throw new HttpError(503, "GitHub publishing is not configured on the worker.");
      const plan = row.plan as PublishPlan, remote = new PublishingGitHub(this.github);
      const { row: review, artifact } = await this.reviews.artifact(row.owner_id, row.review_id);
      if (digest(canonical({ review: review.revision, plan })) !== row.approval_hash) throw new HttpError(409, "Approved publication plan integrity check failed.");
      await this.github.recheck(row.owner_id, row.source as RepositorySource, signal);
      const profile = await remote.profile(row.owner_id);
      let destination = await remote.optionalRepository(plan.destination, profile.token);
      if (!destination) {
        if (!plan.createFork) throw new HttpError(403, "The approved destination repository no longer exists.");
        await guard();
        await remote.client.rest(`/repos/${plan.upstream}/forks`, profile.token, { name: plan.destination.split("/")[1], default_branch_only: false }, signal);
        destination = await remote.optionalRepository(plan.destination, profile.token);
        if (!destination) throw new HttpError(502, "GitHub is still creating the approved fork; retry pending.");
      }
      if ((plan.destinationId && destination.id !== plan.destinationId) || destination.full_name.toLowerCase() !== plan.destination.toLowerCase()) throw new HttpError(409, "Approved destination identity changed.");
      if (plan.mode === "fork") {
        const upstream = await remote.client.rest(`/repos/${plan.upstream}`, profile.token, undefined, signal);
        if (!destination.fork || (destination.parent?.id !== plan.upstreamId && destination.source?.id !== (upstream.source?.id ?? plan.upstreamId))) throw new HttpError(403, "Approved destination is no longer an upstream fork.");
      }
      await save("UPDATE publications SET destination_id=$2 WHERE id=$1", [id, destination.id]);
      let credentials = await remote.writeAccess(row.owner_id, plan.destination, destination.id, plan.installationId, signal, true, plan.workflows);
      if (plan.push && (plan.mode !== "direct" || plan.destinationId !== plan.upstreamId || plan.branch !== row.source.baseBranch || !plan.expectedHead))
        throw new HttpError(409, "Invalid base branch push plan.");
      const recorded = !plan.push && (await client.query("SELECT * FROM publication_heads WHERE session_id=$1", [row.session_id])).rows[0];
      if (recorded && (recorded.destination_id !== String(destination.id) && Number(recorded.destination_id) !== destination.id)) throw new HttpError(409, "Another destination is already bound to this session.");
      if (recorded && recorded.commit_sha !== (plan.previousHead ?? plan.expectedHead) && recorded.commit_sha !== row.commit_sha) throw new HttpError(409, "A newer approved publication already changed this branch.");
      const before = await remote.branch(plan, credentials.token, signal);
      if (before !== plan.expectedHead && (!row.commit_sha || before !== row.commit_sha)) throw new HttpError(409, "Remote branch changed. Prepare a new plan to review the destination.");
      // A closed, retargeted or replaced PR must not receive a branch update.
      // Check before writing Git objects, then reconcile again after the ref update.
      const query = new URLSearchParams({ state: "all", head: `${plan.destination.split("/")[0]}:${plan.branch}`, base: plan.baseBranch, per_page: "100" });
      const findPR = async () => {
        const readToken = plan.mode === "direct" ? credentials.token : credentials.userToken;
        const list = await remote.client.rest(`/repos/${plan.upstream}/pulls?${query}`, readToken, undefined, signal);
        if (!Array.isArray(list)) throw new HttpError(502, "Invalid GitHub pull request list.");
        const matches = list.filter((pr: any) => Number(pr.head?.repo?.id) === Number(destination.id) && pr.head?.ref === plan.branch && pr.base?.ref === plan.baseBranch);
        if (matches.length > 1) throw new HttpError(409, "Multiple pull requests use this task branch; resolve them before retrying.");
        const match = matches[0];
        if (recorded?.branch === plan.branch && recorded.pr_number && Number(recorded.pr_number) !== match?.number)
          throw new HttpError(409, "The session pull request no longer matches the approved branches.");
        if (match && (match.state !== "open" || !String(match.body ?? "").includes(`<!-- zuse-session:${row.session_id} -->`)))
          throw new HttpError(409, "The pull request closed or lost its session marker. Prepare a new plan before publishing.");
        return match;
      };
      if (before && !plan.push) await findPR();
      const parent = plan.mergeParent ?? plan.previousHead ?? plan.expectedHead ?? artifact.baseSha;
      // Reuse a durably recorded commit after a lost ref-update/PR response; never rebuild from the live workspace.
      if (!row.commit_sha) {
        for (const blob of artifact.blobs) {
          await guard();
          const created = await remote.client.rest(`/repos/${plan.destination}/git/blobs`, credentials.token, { content: blob.content, encoding: "base64" }, signal);
          if (created.sha !== blob.sha) throw new HttpError(502, "GitHub blob does not match the approved content.");
        }
        await guard();
        const tree = await remote.client.rest(`/repos/${plan.destination}/git/trees`, credentials.token, { tree: artifact.tree }, signal);
        if (tree.sha !== artifact.treeSha) throw new HttpError(502, "GitHub tree does not match the approved revision.");
        await guard();
        const identity = { name: "Zuse Code", email: "zuse@users.noreply.github.com", date: plan.date };
        const commit = await remote.client.rest(`/repos/${plan.destination}/git/commits`, credentials.token, {
          message: `${plan.title}${plan.push && plan.body ? "\n\n" + plan.body : ""}\n\nZuse review ${review.revision}`, tree: artifact.treeSha, parents: [parent], author: identity, committer: identity,
        }, signal);
        if (!sha(commit.sha) || commit.tree?.sha !== artifact.treeSha || commit.parents?.length !== 1 || commit.parents[0].sha !== parent) throw new HttpError(502, "GitHub commit does not match the approved tree and parent.");
        row.commit_sha = commit.sha;
        await save("UPDATE publications SET commit_sha=$2 WHERE id=$1", [id, commit.sha]);
      }
      const commit = await remote.client.rest(`/repos/${plan.destination}/git/commits/${row.commit_sha}`, credentials.token, undefined, signal);
      if (commit.tree?.sha !== artifact.treeSha || commit.parents?.length !== 1 || commit.parents[0].sha !== parent) throw new HttpError(409, "Recorded commit no longer matches the approved artifact.");
      credentials = await remote.writeAccess(row.owner_id, plan.destination, destination.id, plan.installationId, signal, true, plan.workflows);
      let current = await remote.branch(plan, credentials.token, signal);
      if (current !== row.commit_sha) {
        if (current !== plan.expectedHead) throw new HttpError(409, "Remote task branch changed; no unapproved overwrite was attempted.");
        await guard();
        try {
          if (current === null) await remote.client.rest(`/repos/${plan.destination}/git/refs`, credentials.token, { ref: `refs/heads/${plan.branch}`, sha: row.commit_sha }, signal);
          else await remote.client.rest(`/repos/${plan.destination}/git/refs/heads/${encodeURIComponent(plan.branch)}`, credentials.token, { sha: row.commit_sha, force: false }, signal, "PATCH");
        } catch (error) { if (await remote.branch(plan, credentials.token, signal) !== row.commit_sha) throw error; }
        current = await remote.branch(plan, credentials.token, signal);
      }
      if (current !== row.commit_sha) throw new HttpError(502, "GitHub branch publication could not be confirmed.");
      await guard();
      if (plan.push) {
        await transaction(client, async () => {
          const result = await client.query("UPDATE publications SET status='succeeded',ended_at=now(),lease_expires_at=NULL WHERE id=$1 AND lease_token=$2 AND status='running' AND lease_expires_at>clock_timestamp() RETURNING id", [id, token]);
          if (!result.rowCount) throw new Error("Publishing lease was lost before completion.");
          await client.query("INSERT INTO publication_events(publication_id,type,payload) VALUES($1,'publish.succeeded',$2)", [id, { commitSha: row.commit_sha, repository: plan.destination, branch: plan.branch }]);
        });
        return;
      }
      await client.query(`INSERT INTO publication_heads(session_id,destination,destination_id,branch,commit_sha) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(session_id) DO UPDATE SET commit_sha=EXCLUDED.commit_sha,branch=EXCLUDED.branch,
        pr_number=CASE WHEN publication_heads.branch=EXCLUDED.branch THEN publication_heads.pr_number END,
        pr_url=CASE WHEN publication_heads.branch=EXCLUDED.branch THEN publication_heads.pr_url END`, [row.session_id, plan.destination, destination.id, plan.branch, row.commit_sha]);
      await client.query("INSERT INTO publication_events(publication_id,type,payload) VALUES($1,'publish.branch',$2)", [id, { commitSha: row.commit_sha, repository: plan.destination, branch: plan.branch }]);
      const prToken = plan.mode === "direct" ? credentials.token : credentials.userToken;
      let pr = await findPR(); await guard();
      if (!pr) {
        try { pr = await remote.client.rest(`/repos/${plan.upstream}/pulls`, prToken, { title: plan.title, body: plan.body, head: `${plan.destination.split("/")[0]}:${plan.branch}`, base: plan.baseBranch, ...(plan.draft && { draft: true }) }, signal); }
        catch (error) { pr = await findPR(); if (!pr) throw error; }
      } else pr = await remote.client.rest(`/repos/${plan.upstream}/pulls/${pr.number}`, prToken, { title: plan.title, body: plan.body }, signal, "PATCH");
      if (!Number.isSafeInteger(pr.number) || pr.number < 1 || pr.html_url !== `https://github.com/${plan.upstream}/pull/${pr.number}`) throw new HttpError(502, "GitHub returned an invalid pull request result.");
      await guard();
      await transaction(client, async () => {
        const changed = await client.query("UPDATE publications SET status='succeeded',pr_number=$3,pr_url=$4,ended_at=now(),lease_expires_at=NULL WHERE id=$1 AND lease_token=$2 AND status='running' AND lease_expires_at>clock_timestamp() RETURNING id", [id, token, pr.number, pr.html_url]);
        if (!changed.rowCount) throw new Error("Publishing lease was lost before completion.");
        await client.query("UPDATE publication_heads SET pr_number=$2,pr_url=$3 WHERE session_id=$1", [row.session_id, pr.number, pr.html_url]);
        await client.query("INSERT INTO publication_events(publication_id,type,payload) VALUES($1,'publish.succeeded',$2)", [id, { commitSha: row.commit_sha, url: pr.html_url, number: pr.number }]);
      });
    } catch (error) {
      if (!token || !locked) throw error;
      const transient = !(error instanceof HttpError) || [429, 502, 503].includes(error.statusCode);
      const retry = this.closing || (transient && Number(row.attempts) < 3);
      const message = error instanceof HttpError ? error.message : "Publishing was interrupted or a remote outcome is uncertain; retry reconciles the approved revision.";
      const changed = await this.repository.pool.query(`UPDATE publications SET status=$3,error=$4,retry_after=CASE WHEN $3='queued' THEN now()+interval '5 seconds' ELSE NULL END,
        ended_at=CASE WHEN $3='failed' THEN now() ELSE NULL END,lease_expires_at=NULL WHERE id=$1 AND lease_token=$2 AND status='running' AND lease_expires_at>clock_timestamp() RETURNING id`, [id, token, retry ? "queued" : "failed", message]);
      if (changed.rowCount) await this.repository.pool.query("INSERT INTO publication_events(publication_id,type,payload) VALUES($1,'publish.status',$2)", [id, { status: retry ? "queued" : "failed", error: message }]);
    } finally {
      clearInterval(heartbeat); this.active.delete(id); client.off("error", disconnected); client.off("end", disconnected);
      try { if (locked) await client.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", [`publishing:${row.session_id}`]); } catch { /* broken connection releases the lock server-side */ }
      client.release(controller.signal.aborted);
    }
  }
  async close() {
    if (this.closing) return; this.closing = true; clearInterval(this.timer);
    for (const controller of this.active.values()) controller.abort();
    await this.worker.close(); while (this.ticking) await new Promise((resolve) => setTimeout(resolve, 20)); await this.queue.close();
  }
}
