// Exercises immutable approvals, binary reviews, durable publishing, lost-response reconciliation and fork consent with real local infrastructure.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { copyFile } from "node:fs/promises";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { DeleteBucketCommand } from "@aws-sdk/client-s3";
import { database, migrate } from "../../src/db/database.js";
import { Repository } from "../../src/db/repository.js";
import { ObjectStorage } from "../../src/storage/s3.js";
import { SessionService } from "../../src/api/service.js";
import { createApp } from "../../src/api/app.js";
import { GitHubAuth } from "../../src/github/auth.js";
import { GitHubClient } from "../../src/github/client.js";
import { GitHubRepositories } from "../../src/github/repositories.js";
import { encrypt } from "../../src/github/crypto.js";
import { PostgresSessionStore } from "../../src/sessions/postgres-store.js";
import { DockerSandbox } from "../../src/sandbox/docker.js";
import { PublishingWorker } from "../../src/publishing/worker.js";
import { jobSettings } from "../../src/jobs/config.js";
import { executionReady, workerHealthKey } from "../../src/jobs/health.js";
import { RunQueue } from "../../src/jobs/queue.js";
import { reviewFixture } from "../support/review-fixture.js";

test("reviews bind explicit approval to immutable trees and publishing reconciles duplicate/lost outcomes", { timeout: 240000 }, async () => {
  const fixture = await reviewFixture(), url = new URL("postgresql://zuse:zuse-local-development@127.0.0.1:54329/zuse"), schema = `publish_${randomUUID().replaceAll("-", "")}`;
  const admin = database(url.href); await admin.query(`CREATE SCHEMA ${schema}`); url.searchParams.set("options", `-c search_path=${schema}`);
  const pool = database(url.href); await migrate(pool); const repository = new Repository(pool), owner = randomUUID(), other = randomUUID(); await repository.user(owner); await repository.user(other);
  const options = { endpoint: "http://127.0.0.1:9000", bucket: `zuse-publish-${randomUUID()}`, region: "us-east-1", accessKeyId: "zuse-local", secretAccessKey: "zuse-local-development", forcePathStyle: true };
  const objects = new ObjectStorage(options); await objects.initialize();
  const keys = generateKeyPairSync("rsa", { modulusLength: 2048 }), settings = { appId: "42", clientId: "client", clientSecret: "client-secret", privateKey: keys.privateKey,
    encryptionKey: randomBytes(32), origin: "https://zuse.test", callback: "https://zuse.test/auth/github/callback", secure: true };
  const repos = new Map<string, any>([["alpha/project", { id: 101, full_name: "alpha/project", private: true, owner: { login: "alpha", type: "User" }, default_branch: "main", permissions: { pull: true, push: true } }]]);
  const branches = new Map<string, string>(), commits = new Map<string, any>(), prs: any[] = [], writes: Array<{ path: string; body: any }> = [];
  let treeSha = "", lostRef = true, lostPR = true, revoked = false, forkCreates = 0, holdUpload = false, uploadStarted = false;
  const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const client = new GitHubClient(settings, async (input, init) => {
    const url = new URL(String(input)), path = decodeURIComponent(url.pathname), body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const mutation = init?.method === "POST" || init?.method === "PATCH";
    if (path === "/user") return response({ id: 1, login: "alpha" });
    if (path.startsWith("/app/installations/") && path.endsWith("/access_tokens")) return response({ token: "write-or-read-secret", permissions: body.permissions, expires_at: new Date(Date.now() + 3600000).toISOString() });
    if (path.startsWith("/app/installations/")) return response({ app_id: 42, account: { login: "alpha" }, repository_selection: "all", permissions: { contents: "write", pull_requests: "write" } });
    if (/^\/user\/installations\/\d+\/repositories$/.test(path)) return response({ repositories: [...repos.values()].map((repo) => ({ ...repo, permissions: { pull: true, push: !revoked } })) });
    const match = path.match(/^\/repos\/([^/]+\/[^/]+)(.*)$/); if (!match) return response({}, 404);
    const name = match[1]!, suffix = match[2]!, repo = repos.get(name);
    if (!suffix) return repo ? response({ ...repo, permissions: { pull: true, push: !revoked } }) : response({}, 404);
    if (suffix === "/installation") return response({ app_id: 42, id: 1 });
    if (suffix === "/branches/main") return response({ name: "main", commit: { sha: fixture.baseSha } });
    if (suffix === "/forks" && mutation) {
      writes.push({ path, body }); forkCreates++;
      const fullName = `alpha/${body.name}`;
      repos.set(fullName, { id: 202, full_name: fullName, private: false, fork: true, owner: { login: "alpha", type: "User" }, source: { id: repo.id }, parent: { id: repo.id }, permissions: { pull: true, push: true } });
      return response(repos.get(fullName), 202);
    }
    if (suffix.startsWith("/git/ref/heads/")) { const head = branches.get(`${name}:${suffix.slice(15)}`); return head ? response({ object: { sha: head } }) : response({}, 404); }
    if (suffix === "/git/blobs") {
      if (holdUpload) {
        uploadStarted = true;
        await new Promise<never>((_resolve, reject) => {
          const abort = () => reject(new Error("publisher stopped during upload"));
          init?.signal?.addEventListener("abort", abort, { once: true }); if (init?.signal?.aborted) abort();
        });
      }
      writes.push({ path, body }); const bytes = Buffer.from(body.content, "base64"); return response({ sha: createHash("sha1").update(Buffer.from(`blob ${bytes.length}\0`)).update(bytes).digest("hex") });
    }
    if (suffix === "/git/trees") { writes.push({ path, body }); assert.ok(body.tree.length > 0); return response({ sha: treeSha }); }
    if (suffix === "/git/commits") {
      writes.push({ path, body }); const sha = createHash("sha1").update(JSON.stringify(body)).digest("hex");
      const commit = { sha, tree: { sha: body.tree }, parents: body.parents.map((parent: string) => ({ sha: parent })) }; commits.set(sha, commit); return response(commit);
    }
    if (suffix.startsWith("/git/commits/")) return commits.has(suffix.slice(13)) ? response(commits.get(suffix.slice(13))) : response({}, 404);
    if (suffix === "/git/refs" || suffix.startsWith("/git/refs/heads/")) {
      writes.push({ path, body }); assert.notEqual(body.force, true);
      const branch = suffix === "/git/refs" ? body.ref.slice(11) : suffix.slice(16), key = `${name}:${branch}`;
      if (suffix === "/git/refs" && branches.has(key)) return response({}, 422);
      if (suffix !== "/git/refs" && commits.get(body.sha)?.parents[0]?.sha !== branches.get(key)) return response({}, 422);
      branches.set(key, body.sha);
      if (lostRef) { lostRef = false; throw new Error("response lost after successful ref write"); }
      return response({ object: { sha: body.sha } });
    }
    if (suffix === "/pulls" && !mutation) return response(prs.filter((pr) => pr.upstream === name && `${pr.head.repo.full_name.split("/")[0]}:${pr.head.ref}` === url.searchParams.get("head")));
    if (suffix === "/pulls" && mutation) {
      writes.push({ path, body }); const [login, branch] = body.head.split(":"), destination = [...repos.values()].find((candidate) => candidate.full_name.startsWith(`${login}/`) && branches.has(`${candidate.full_name}:${branch}`));
      assert.ok(destination);
      const pr = { number: prs.length + 1, state: "open", upstream: name, title: body.title, body: body.body, head: { ref: branch, repo: destination }, base: { ref: body.base }, html_url: `https://github.com/${name}/pull/${prs.length + 1}` };
      prs.push(pr); if (lostPR) { lostPR = false; throw new Error("response lost after successful PR creation"); } return response(pr, 201);
    }
    if (/^\/pulls\/\d+$/.test(suffix) && !mutation) return response(prs.find(pr => pr.number === Number(suffix.split("/")[2])));
    if (/^\/pulls\/\d+$/.test(suffix)) { writes.push({ path, body }); const pr = prs.find((item) => item.upstream === name && item.number === Number(suffix.split("/")[2])); Object.assign(pr, body); return response(pr); }
    return response({}, 404);
  });
  const auth = new GitHubAuth(pool, client), github = new GitHubRepositories(auth, client);
  await pool.query("INSERT INTO github_accounts(owner_id,github_id,login,tokens) VALUES($1,1,'alpha',$2)", [owner, encrypt(settings.encryptionKey, { access: "user-secret", expiresAt: Date.now() + 3600000 }, `github:${owner}`)]);
  const model = { model: "test", baseUrl: "http://127.0.0.1:1/v1", contextWindow: 32768, maxTokens: 4096, timeoutMs: 30000 };
  const service = new SessionService(repository, objects, model, new Map(), github, async (_source, _token, file) => { await copyFile(fixture.initial, file); });
  const token = "a".repeat(48), headers = { authorization: `Bearer ${token}` }, otherHeaders = { authorization: `Bearer ${"b".repeat(48)}` };
  const app = createApp(service, new Map([[token, owner], ["b".repeat(48), other]]));
  const jobs = { ...jobSettings({ REDIS_URL: "redis://127.0.0.1:16379" }), prefix: `pub_${randomUUID().replaceAll("-", "")}`, pollMs: 100 };
  let worker = new PublishingWorker(repository, service.reviews, jobs, github); const sessions: string[] = [];
  async function checkpoint(session: string, extra?: string) {
    const store = await PostgresSessionStore.open(repository, objects, session, owner), saved = await store.committed();
    const sandbox = await DockerSandbox.create(undefined, { archive: extra ? saved.archive : fixture.latest });
    try { if (extra) await sandbox.execute("write", { path: "later.txt", content: extra }); await store.commit([], "test changes", (file) => sandbox.checkpoint(file)); }
    finally { await sandbox.dispose(); await store.close(); }
  }
  async function publication(id: string) { for (let i = 0; i < 500; i++) { const row = await service.publishing.get(owner, id); if (["succeeded", "failed"].includes(row.status)) return row; await delay(100); } throw new Error("Publication did not settle."); }
  try {
    const session = await service.createRepository(owner, { fullName: "alpha/project", installationId: 1, branch: "main" }, "Publishing test"); sessions.push(session.id); await checkpoint(session.id);
    const reviewResponse = await app.inject({ method: "POST", url: `/sessions/${session.id}/reviews`, headers }); assert.equal(reviewResponse.statusCode, 201, reviewResponse.body); const review = reviewResponse.json();
    assert.equal((await app.inject({ url: `/reviews/${review.id}`, headers: otherHeaders })).statusCode, 404);
    const patch = await app.inject({ url: `/reviews/${review.id}/patch`, headers }); assert.equal(patch.statusCode, 200); assert.match(patch.body, /GIT binary patch/);
    assert.equal(review.files.some((file: any) => file.path === "binary.bin" && file.binary), true); assert.match(review.verification.note, /not rerun/);
    const planned = await app.inject({ method: "POST", url: `/reviews/${review.id}/publish-plan`, headers, payload: { mode: "direct", installationId: 1, title: "Approved changes" } });
    assert.equal(planned.statusCode, 201, planned.body); const plan = planned.json();
    assert.equal(writes.length, 0, "Preparing a plan must not write commits, branches, forks or PRs.");
    assert.equal((await app.inject({ method: "POST", url: `/publications/${plan.id}/approve`, headers: otherHeaders, payload: { approvalHash: plan.approval_hash } })).statusCode, 404);
    assert.equal((await app.inject({ method: "POST", url: `/publications/${plan.id}/approve`, headers, payload: { approvalHash: "0".repeat(64) } })).statusCode, 409);
    const approvals = await Promise.all([1, 2].map(() => app.inject({ method: "POST", url: `/publications/${plan.id}/approve`, headers, payload: { approvalHash: plan.approval_hash } })));
    for (const result of approvals) assert.equal(result.statusCode, 202, result.body);
    assert.equal((await app.inject({ method: "DELETE", url: `/sessions/${session.id}`, headers })).statusCode, 409);
    await checkpoint(session.id, "not in the already approved snapshot");
    treeSha = review.treeSha;
    const transport = new RunQueue(repository, jobs);
    try {
      const redis = await transport.queue.getBackend().client;
      await redis.set(workerHealthKey(transport), "test", { PX: 60000 });
      const run = worker.worker.run.bind(worker.worker);
      worker.worker.run = async () => { throw new Error("simulated consumer exit"); };
      await worker.start();
      await assert.rejects(executionReady(transport, true), /Publishing worker/);
      worker.worker.run = run;
      const done = await publication(plan.id);
      assert.equal(done.status, "succeeded", done.error);
      await executionReady(transport, true);
    } finally { await transport.close(); }
    const done = await service.publishing.get(owner, plan.id);
    assert.equal(prs.length, 1); assert.equal(writes.filter((item) => item.path.endsWith("/git/refs")).length, 1); assert.equal(writes.filter((item) => item.path.endsWith("/pulls")).length, 1);
    const uploadedTree = writes.find((item) => item.path.endsWith("/git/trees"))!.body.tree;
    assert.equal(uploadedTree.some((item: any) => item.path === "later.txt"), false, "Later agent edits must not enter an already approved publication.");
    assert.doesNotMatch(JSON.stringify(done), /write-or-read-secret|user-secret/);
    const beforeDuplicate = writes.length; await worker.queue.add("publish", { id: plan.id }, { jobId: randomUUID() }); await delay(300); assert.equal(writes.length, beforeDuplicate);
    const second = await service.reviews.create(owner, session.id); treeSha = second.treeSha;
    const closedPlan = await service.publishing.plan(owner, second.id, { mode: "direct", installationId: 1, title: "Closed PR" });
    prs[0].state = "closed";
    const beforeClosed = writes.length;
    await service.publishing.approve(owner, closedPlan.id, closedPlan.approval_hash, false);
    const closed = await publication(closedPlan.id);
    assert.equal(closed.status, "failed"); assert.match(closed.error, /closed/);
    assert.equal(writes.length, beforeClosed, "Do not push to a closed PR before checking its state.");
    prs[0].state = "open";
    const secondPlan = await service.publishing.plan(owner, second.id, { mode: "direct", installationId: 1, title: "Approved follow-up" });
    await service.publishing.approve(owner, secondPlan.id, secondPlan.approval_hash, false); const updated = await publication(secondPlan.id); assert.equal(updated.status, "succeeded", updated.error);
    assert.equal(prs.length, 1); assert.equal(updated.pr_number, done.pr_number); assert.equal(commits.get(updated.commit_sha).parents[0].sha, done.commit_sha);
    // Simulate a worker dying after the remote ref changed but before recording publication_heads.
    await worker.worker.pause();
    const interrupted = await service.publishing.plan(owner, second.id, { mode: "direct", installationId: 1, title: "Recover approved publication" });
    await service.publishing.approve(owner, interrupted.id, interrupted.approval_hash, false);
    const interruptedCommit = createHash("sha1").update(`recovery:${interrupted.id}`).digest("hex");
    commits.set(interruptedCommit, { sha: interruptedCommit, tree: { sha: second.treeSha }, parents: [{ sha: updated.commit_sha }] });
    branches.set(`alpha/project:${session.repository.taskBranch}`, interruptedCommit);
    await pool.query("UPDATE publications SET status='running',commit_sha=$2,lease_token=$3,lease_expires_at=now()-interval '1 second',attempts=1 WHERE id=$1", [interrupted.id, interruptedCommit, randomUUID()]);
    const beforeRecovery = writes.length; worker.worker.resume(); await worker.tick();
    const recovered = await publication(interrupted.id); assert.equal(recovered.status, "succeeded", recovered.error);
    assert.equal(recovered.commit_sha, interruptedCommit); assert.equal(prs.length, 1);
    assert.equal(writes.slice(beforeRecovery).some((item) => item.path.includes("/git/")), false, "Reconciliation must not repeat the already confirmed commit/ref writes.");
    const stalePlan = await service.publishing.plan(owner, second.id, { mode: "direct", installationId: 1, title: "Stale" });
    await checkpoint(session.id, "new workspace revision");
    await assert.rejects(service.publishing.approve(owner, stalePlan.id, stalePlan.approval_hash, false), /Workspace changed/);
    await worker.close();
    // A new public upstream requires explicit fork consent before any fork API request.
    repos.set("upstream/project", { ...repos.get("alpha/project"), id: 303, full_name: "upstream/project", private: false, owner: { login: "upstream", type: "User" } });
    const forkSession = await service.createRepository(owner, { fullName: "upstream/project", branch: "main" }, "Fork test"); sessions.push(forkSession.id); await checkpoint(forkSession.id);
    const forkReview = await service.reviews.create(owner, forkSession.id); treeSha = forkReview.treeSha;
    const forkPlan = await service.publishing.plan(owner, forkReview.id, { mode: "fork", installationId: 1, forkName: "project-fork", title: "Fork contribution" });
    assert.equal(forkPlan.plan.createFork, true); assert.equal(forkCreates, 0);
    await assert.rejects(service.publishing.approve(owner, forkPlan.id, forkPlan.approval_hash, false), /explicit consent/);
    await service.publishing.approve(owner, forkPlan.id, forkPlan.approval_hash, true);
    // Restarting the publisher does not lose accepted work.
    worker = new PublishingWorker(repository, service.reviews, jobs, github); await worker.start(); const forked = await publication(forkPlan.id); assert.equal(forked.status, "succeeded", forked.error);
    assert.equal(forkCreates, 1); assert.ok(forked.pr_url.startsWith("https://github.com/upstream/project/pull/"));
    // Permission removal after approval blocks writes before the destination is mutated.
    await worker.worker.pause(); const deniedPlan = await service.publishing.plan(owner, forkReview.id, { mode: "fork", installationId: 1, forkName: "project-fork", title: "Permission test" });
    await service.publishing.approve(owner, deniedPlan.id, deniedPlan.approval_hash, false); revoked = true; const beforeDenied = writes.length;
    worker.worker.resume(); const denied = await publication(deniedPlan.id); assert.equal(denied.status, "failed"); assert.equal(writes.length, beforeDenied);
    revoked = false; await worker.worker.pause();
    const conflictPlan = await service.publishing.plan(owner, forkReview.id, { mode: "fork", installationId: 1, forkName: "project-fork", title: "Branch conflict" });
    await service.publishing.approve(owner, conflictPlan.id, conflictPlan.approval_hash, false);
    const forkBranch = `alpha/project-fork:${forkSession.repository.taskBranch}`;
    branches.set(forkBranch, "f".repeat(40)); const beforeConflict = writes.length;
    worker.worker.resume(); const conflict = await publication(conflictPlan.id); assert.equal(conflict.status, "failed"); assert.match(conflict.error, /branch changed/);
    assert.equal(writes.length, beforeConflict); assert.equal(branches.get(forkBranch), "f".repeat(40));
    // After the owner resolves the conflict, retry keeps the same explicit approval and PR.
    branches.set(forkBranch, conflictPlan.plan.expectedHead);
    await service.publishing.approve(owner, conflictPlan.id, conflictPlan.approval_hash, false, true);
    const retried = await publication(conflictPlan.id); assert.equal(retried.status, "succeeded", retried.error); assert.equal(prs.length, 2);
    // Graceful shutdown preserves an in-flight approved job for the next worker instead of consuming its approval.
    const stoppedPlan = await service.publishing.plan(owner, forkReview.id, { mode: "fork", installationId: 1, forkName: "project-fork", title: "Survive worker restart" });
    holdUpload = true; await service.publishing.approve(owner, stoppedPlan.id, stoppedPlan.approval_hash, false);
    for (let i = 0; i < 100 && !uploadStarted; i++) await delay(100);
    assert.equal(uploadStarted, true); await worker.close();
    assert.equal((await service.publishing.get(owner, stoppedPlan.id)).status, "queued");
    holdUpload = false; worker = new PublishingWorker(repository, service.reviews, jobs, github); await worker.start();
    const restarted = await publication(stoppedPlan.id); assert.equal(restarted.status, "succeeded", restarted.error); assert.equal(prs.length, 2);

    // A merged PR may have had its branch automatically deleted.
    prs[0].state = "closed"; prs[0].merged = true;
    prs[0].merge_commit_sha = "b".repeat(40);
    commits.set(prs[0].merge_commit_sha, { sha: prs[0].merge_commit_sha, tree: { sha: second.treeSha } });
    branches.delete("alpha/project:" + plan.plan.branch);
    const followup = await service.reviews.create(owner, session.id); treeSha = followup.treeSha;
    const next = await service.publishing.plan(owner, followup.id, { mode: "direct", installationId: 1, title: "After merge" });
    assert.notEqual(next.plan.branch, plan.plan.branch);
    assert.equal(next.plan.expectedHead, null);
    assert.equal(next.plan.previousHead, recovered.commit_sha);
    await service.publishing.approve(owner, next.id, next.approval_hash, false);
    const opened = await publication(next.id);
    assert.equal(opened.status, "succeeded", opened.error);
    assert.equal(prs.length, 3);
    assert.equal(prs[2].head.ref, next.plan.branch);
    assert.equal(commits.get(opened.commit_sha).parents[0].sha, prs[0].merge_commit_sha);
    const again = await service.publishing.plan(owner, followup.id, { mode: "direct", installationId: 1, title: "Follow-up" });
    assert.equal(again.plan.branch, next.plan.branch);
    assert.equal(again.plan.expectedHead, opened.commit_sha);

    branches.set("alpha/project:main", fixture.baseSha);
    const start = writes.length;
    const pushInput = { push: true, mode: "direct" as const, installationId: 1, title: "Push reviewed code" };
    const pushResponse = await app.inject({ method: "POST", url: `/reviews/${followup.id}/publish-plan`, headers, payload: pushInput });
    assert.equal(pushResponse.statusCode, 201, pushResponse.body);
    const push = pushResponse.json();
    assert.equal(push.plan.branch, "main");
    assert.equal(writes.length, start);
    branches.set("alpha/project:main", "e".repeat(40));
    await service.publishing.approve(owner, push.id, push.approval_hash, false);
    assert.equal((await publication(push.id)).status, "failed");
    assert.equal(writes.length, start);
    branches.set("alpha/project:main", fixture.baseSha);
    await service.publishing.approve(owner, push.id, push.approval_hash, false, true);
    const pushed = await publication(push.id);
    assert.equal(pushed.status, "succeeded", pushed.error);
    assert.equal(branches.get("alpha/project:main"), pushed.commit_sha);
    assert.equal(pushed.pr_url, null);
    assert.equal(prs.length, 3);
    assert.equal(writes.slice(start).some(w => w.path.includes("/pulls")), false);
    await assert.rejects(service.publishing.plan(owner, followup.id, pushInput), /already on the base/);
  } finally {
    await app.close(); await worker.close();
    const cleanup = new PublishingWorker(repository, service.reviews, jobs, github); await cleanup.queue.obliterate({ force: true }); await cleanup.close();
    for (const id of sessions) await objects.removeSession(id);
    await objects.client.send(new DeleteBucketCommand({ Bucket: options.bucket })); objects.close();
    await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); await fixture.close();
  }
});
