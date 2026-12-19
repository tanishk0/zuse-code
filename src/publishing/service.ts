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
  async plan(owner: string, review: string, input: { mode: "direct" | "fork"; installationId: number; forkName?: string; title: string; body?: string; draft?: boolean; push?: boolean }) {
    if (!this.github) throw new HttpError(503, "Configure GitHub before publishing; patch export remains available.");
    const { row, artifact } = await this.reviews.artifact(owner, review), source = row.repository as RepositorySource | null;
    if (!source?.taskBranch) throw new HttpError(400, "Only GitHub-backed sessions can publish; export a patch for this development workspace.");
    if (input.push && (input.mode !== "direct" || input.draft || input.forkName)) throw new HttpError(400, "A base branch push cannot create a fork or draft PR.");
    const previous = !input.push && (await this.repository.pool.query("SELECT * FROM publication_heads WHERE session_id=$1", [row.session_id])).rows[0];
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
      ...destination, installationId: input.installationId, branch: branchName(input.push ? source.baseBranch : previous?.branch ?? source.taskBranch), expectedHead: previous?.commit_sha ?? null,
      ...(input.push && { push: true }),
      ...(input.draft && { draft: true }), workflows, title: input.title, body: input.push ? input.body ?? "" : `${input.body ?? artifact.summary}\n\n<!-- zuse-session:${row.session_id} -->`, date: new Date().toISOString().replace(/\.\d{3}Z$/, "Z") };
    if (!plan.push && plan.branch === plan.baseBranch && plan.mode === "direct")
      throw new HttpError(409, "A PR must use a separate task branch.");
    if (!plan.createFork) {
      const { token } = await remote.writeAccess(owner, plan.destination, plan.destinationId!, plan.installationId, undefined, false, workflows);
      if (plan.push) {
        // A review is a complete tree. Only replace the imported base or a tree
        // that this session already published, never unrelated upstream work.
        const head = await remote.branch(plan, token);
        if (!head) throw new HttpError(409, "The base branch no longer exists.");
        if (head !== artifact.baseSha) {
          const commit = await remote.client.rest(`/repos/${plan.destination}/git/commits/${head}`, token);
          const prior = (await this.repository.pool.query(`SELECT p.review_id FROM publications p JOIN reviews r ON r.id=p.review_id
            WHERE p.session_id=$1 AND p.status='succeeded' AND r.tree_sha=$2 ORDER BY p.created_at DESC LIMIT 1`,
            [row.session_id, commit.tree?.sha])).rows[0];
          if (!prior || commit.sha !== head) throw new HttpError(409, "The base branch has other changes. Open a PR or start from the latest base before pushing.");
          if (commit.tree.sha === artifact.treeSha) throw new HttpError(409, "These changes are already on the base branch.");
          plan.workflows = needsWorkflowGrant(artifact, (await this.reviews.artifact(owner, prior.review_id)).artifact);
        }
        plan.expectedHead = head;
      } else if (previous?.pr_number) {
        const pr = await remote.client.rest(`/repos/${plan.upstream}/pulls/${previous.pr_number}`, token);
        if (pr.number !== Number(previous.pr_number) || pr.head?.ref !== previous.branch || pr.base?.ref !== plan.baseBranch ||
            Number(pr.head?.repo?.id) !== Number(previous.destination_id) || !String(pr.body ?? "").includes(`<!-- zuse-session:${row.session_id} -->`))
          throw new HttpError(409, "The previous PR no longer matches this session. Check its branches and session marker.");
        if (pr.state === "closed") {
          if (pr.merged && older?.treeSha === artifact.treeSha) throw new HttpError(409, "The previous PR already merged these changes.");
          // After a squash/rebase, the old task tip may not be an ancestor of
          // the base. Use the merge result when it has exactly the reviewed tree.
          if (pr.merged && plan.mode === "direct" && /^[a-f0-9]{40}$/.test(pr.merge_commit_sha)) {
            const merged = await remote.client.rest(`/repos/${plan.upstream}/git/commits/${pr.merge_commit_sha}`, token);
            if (merged.sha === pr.merge_commit_sha && merged.tree?.sha === older?.treeSha) plan.mergeParent = merged.sha;
          }
          plan.previousHead = previous.commit_sha;
          plan.expectedHead = null;
          plan.branch = branchName(`${source.taskBranch}-${randomUUID().slice(0, 8)}`);
        } else if (pr.state === "open") delete plan.draft;
        else throw new HttpError(409, "Could not verify the previous PR state.");
      }
      if (!plan.push && await remote.branch(plan, token) !== plan.expectedHead) throw new HttpError(409, "Task branch changed outside this session; resolve it before publishing.");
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
      if ((!retry || plan.push) && session.checkpoint_id !== row.checkpoint_id) throw new HttpError(409, "Workspace changed after review; create a new review before approving.");
      if ((!retry || plan.push) && (await client.query("SELECT 1 FROM runs WHERE session_id=$1 AND status IN ('queued','running')", [existing.session_id])).rowCount) throw new HttpError(409, "Wait for the active run before approving publication.");
      if ((await client.query("SELECT 1 FROM publications WHERE session_id=$1 AND id!=$2 AND status IN ('queued','running')", [existing.session_id, id])).rowCount)
        throw new HttpError(409, "Another publication is already queued or running for this session.");
      const head = (await client.query("SELECT commit_sha FROM publication_heads WHERE session_id=$1", [existing.session_id])).rows[0];
      if (!plan.push && (head?.commit_sha ?? null) !== (plan.previousHead ?? plan.expectedHead) && head?.commit_sha !== publication.commit_sha) throw new HttpError(409, "A newer publication changed this destination; prepare another plan.");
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
