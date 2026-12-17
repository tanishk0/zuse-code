// Creates reviewable publication plans and queues mutations only after explicit approval of the exact revision and destination.
import { randomUUID } from "node:crypto";
import { transaction } from "../db/database.js";
import { HttpError, Repository } from "../db/repository.js";
import { lockQuota } from "../quotas/budgets.js";
import { quotaSettings } from "../quotas/config.js";
import type { GitHubRepositories, RepositorySource } from "../github/repositories.js";
import { branchName } from "../github/repositories.js";
import { canonical, digest } from "../review/digest.js";
import { ReviewService } from "../review/service.js";
import type { PublishPlan } from "../review/types.js";
import { PublishingGitHub } from "./github.js";
import { needsWorkflowGrant } from "./workflows.js";

export class PublishingService {
  constructor(readonly repository: Repository, readonly reviews: ReviewService, private github?: GitHubRepositories) {}
  async plan(owner: string, review: string, input: { mode: "direct" | "fork"; installationId: number; forkName?: string; title: string; body?: string; draft?: boolean }) {
    if (!this.github) throw new HttpError(503, "Configure GitHub before publishing; patch export remains available.");
    const { row, artifact } = await this.reviews.artifact(owner, review), source = row.repository as RepositorySource | null;
    if (!source?.taskBranch) throw new HttpError(400, "Only GitHub-backed sessions can publish; export a patch for this development workspace.");
    const previous = (await this.repository.pool.query("SELECT * FROM publication_heads WHERE session_id=$1", [row.session_id])).rows[0];
    if (!artifact.files.length && !previous) throw new HttpError(409, "There are no changes to publish.");
    if (!Number.isSafeInteger(input.installationId) || input.installationId < 1) throw new HttpError(400, "Invalid destination installation.");
    let older;
    if (previous) {
      const parent = (await this.repository.pool.query("SELECT review_id FROM publications WHERE session_id=$1 AND commit_sha=$2 ORDER BY created_at DESC LIMIT 1", [row.session_id, previous.commit_sha])).rows[0];
      if (!parent) throw new HttpError(409, "Previous published revision cannot be verified.");
      older = (await this.reviews.artifact(owner, parent.review_id)).artifact;
    }
    const workflows = needsWorkflowGrant(artifact, older);
    const remote = new PublishingGitHub(this.github), destination = await remote.destination(owner, source, input.mode, input.installationId, input.forkName, workflows);
    if (previous && previous.destination.toLowerCase() !== destination.destination.toLowerCase()) throw new HttpError(409, "This session already publishes to another destination.");
    const plan: PublishPlan = { mode: input.mode, upstream: source.fullName, upstreamId: source.repoId, baseBranch: source.baseBranch,
      ...destination, installationId: input.installationId, branch: branchName(source.taskBranch), expectedHead: previous?.commit_sha ?? null,
      ...(input.draft && { draft: true }), workflows, title: input.title, body: `${input.body ?? artifact.summary}\n\n<!-- zuse-session:${row.session_id} -->`, date: new Date().toISOString().replace(/\.\d{3}Z$/, "Z") };
    if (!plan.createFork) {
      const { token } = await remote.writeAccess(owner, plan.destination, plan.destinationId!, plan.installationId, undefined, false, workflows);
      if (await remote.branch(plan, token) !== plan.expectedHead) throw new HttpError(409, "Task branch changed outside this session; resolve it before publishing.");
    }
    const id = randomUUID(), approval = digest(canonical({ review: row.revision, plan }));
    await this.repository.pool.query("INSERT INTO publications(id,session_id,review_id,plan,approval_hash) VALUES($1,$2,$3,$4,$5)", [id, row.session_id, review, plan, approval]);
    return this.get(owner, id);
  }
  async get(owner: string, id: string) {
    const row = (await this.repository.pool.query(`SELECT p.* FROM publications p JOIN sessions s ON s.id=p.session_id WHERE p.id=$1 AND s.owner_id=$2 AND s.status!='deleted'`, [id, owner])).rows[0];
    if (!row) throw new HttpError(404, "Publication not found.");
    const { lease_token: _token, lease_expires_at: _lease, ...visible } = row;
    return visible;
  }
  async list(owner: string, session: string) {
    await this.repository.session(session, owner);
    return (await this.repository.pool.query("SELECT id,review_id,status,plan,approval_hash,approved_at,commit_sha,pr_url,error,created_at FROM publications WHERE session_id=$1 ORDER BY created_at DESC LIMIT 100", [session])).rows;
  }
  async approve(owner: string, id: string, hash: string, approveFork: boolean, retry = false) {
    const existing = await this.get(owner, id);
    if (!this.github) throw new HttpError(503, "GitHub integration is not configured.");
    const { row } = await this.reviews.artifact(owner, existing.review_id);
    await this.github.recheck(owner, row.repository as RepositorySource);
    const client = await this.repository.pool.connect();
    try { return await transaction(client, async () => {
      await lockQuota(client);
      const session = (await client.query("SELECT checkpoint_id FROM sessions WHERE id=$1 AND owner_id=$2 AND status='ready' FOR UPDATE", [existing.session_id, owner])).rows[0];
      if (!session) throw new HttpError(404, "Session not found.");
      const publication = (await client.query("SELECT * FROM publications WHERE id=$1 FOR UPDATE", [id])).rows[0], plan = publication.plan as PublishPlan;
      if (publication.approval_hash !== hash || (plan.createFork && !approveFork)) throw new HttpError(409, "Approval must match this exact plan, including explicit consent to create its fork.");
      if (["queued", "running", "succeeded"].includes(publication.status)) return publication.id as string;
      if (retry ? publication.status !== "failed" || !publication.approved_at : publication.status !== "awaiting_approval") throw new HttpError(409, "Publication is not awaiting this operation.");
      if (retry && publication.retries >= quotaSettings().publishRetries) throw new HttpError(429, "Manual publishing retry allowance exhausted; prepare and review another plan.");
      if (!retry && session.checkpoint_id !== row.checkpoint_id) throw new HttpError(409, "Workspace changed after review; create a new review before approving.");
      if (!retry && (await client.query("SELECT 1 FROM runs WHERE session_id=$1 AND status IN ('queued','running')", [existing.session_id])).rowCount) throw new HttpError(409, "Wait for the active run before approving publication.");
      if ((await client.query("SELECT 1 FROM publications WHERE session_id=$1 AND id!=$2 AND status IN ('queued','running')", [existing.session_id, id])).rowCount)
        throw new HttpError(409, "Another publication is already queued or running for this session.");
      const head = (await client.query("SELECT commit_sha FROM publication_heads WHERE session_id=$1", [existing.session_id])).rows[0];
      if ((head?.commit_sha ?? null) !== plan.expectedHead && head?.commit_sha !== publication.commit_sha) throw new HttpError(409, "A newer publication changed this destination; prepare another plan.");
      const count = Number((await client.query("SELECT count(*) FROM publications p JOIN sessions s ON s.id=p.session_id WHERE s.owner_id=$1 AND p.approved_at>now()-interval '1 hour'", [owner])).rows[0].count);
      if (!retry && count >= quotaSettings().publishApprovals) throw new HttpError(429, "Publishing approval allowance is exhausted for this rolling hour.");
      await client.query("UPDATE publications SET status='queued',approved_at=COALESCE(approved_at,now()),attempts=0,retries=retries+$2,error=NULL,ended_at=NULL,retry_after=NULL WHERE id=$1", [id, retry ? 1 : 0]);
      await client.query("INSERT INTO publication_events(publication_id,type,payload) VALUES($1,$2,$3)", [id, retry ? "publish.retried" : "publish.approved", { revision: row.revision, approvalHash: hash }]);
      return id;
    }); } finally { client.release(); }
  }
  async events(owner: string, id: string, after: number) {
    await this.get(owner, id);
    return (await this.repository.pool.query("SELECT sequence::text,type,payload,created_at FROM publication_events WHERE publication_id=$1 AND sequence>$2 ORDER BY sequence LIMIT 100", [id, after])).rows;
  }
}
