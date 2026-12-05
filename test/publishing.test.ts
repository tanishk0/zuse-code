// Checks stable approval hashes and prevents workflow publishing from silently using insufficient or overly broad credentials.
import assert from "node:assert/strict";
import { test } from "node:test";
import { canonical, digest } from "../src/review/digest.js";
import { PublishingGitHub } from "../src/publishing/github.js";
import type { GitHubRepositories } from "../src/github/repositories.js";
import { needsWorkflowGrant } from "../src/publishing/workflows.js";

test("approval digests bind the revision, destination and content independently of JSON key order", () => {
  const first = { review: "a", plan: { destination: "alpha/repo", title: "Change", workflows: false } };
  assert.equal(digest(canonical(first)), digest(canonical({ plan: { title: "Change", workflows: false, destination: "alpha/repo" }, review: "a" })));
  assert.notEqual(digest(canonical(first)), digest(canonical({ ...first, review: "b" })));
  assert.notEqual(digest(canonical(first)), digest(canonical({ ...first, plan: { ...first.plan, destination: "alpha/other" } })));
});
test("workflow changes require an explicit scoped workflow grant and read-only planning mints no token", async () => {
  let workflow = false, issued = 0;
  const github = { auth: { userToken: async () => "user-token" }, client: { settings: { appId: "42" }, jwt: () => "jwt", rest: async (path: string, _token: string, body?: any) => {
    if (path === "/repos/alpha/repo") return { id: 1, permissions: { push: true } };
    if (path === "/app/installations/1") return { app_id: 42, permissions: { contents: "write", pull_requests: "write", ...(workflow ? { workflows: "write" } : {}) } };
    if (path.startsWith("/user/installations/1/repositories")) return { repositories: [{ id: 1, permissions: { push: true } }] };
    issued++; assert.deepEqual(body, { repository_ids: [1], permissions: { contents: "write", pull_requests: "write", workflows: "write" } });
    return { token: "scoped-token", permissions: body.permissions };
  } } } as unknown as GitHubRepositories;
  const remote = new PublishingGitHub(github);
  await assert.rejects(remote.writeAccess("owner", "alpha/repo", 1, 1, undefined, false, true), /Workflows write/);
  assert.equal(issued, 0); workflow = true;
  await remote.writeAccess("owner", "alpha/repo", 1, 1, undefined, false, true); assert.equal(issued, 0);
  assert.equal((await remote.writeAccess("owner", "alpha/repo", 1, 1, undefined, true, true)).token, "scoped-token"); assert.equal(issued, 1);
});
test("reverting a previously published workflow still requires workflow permission when the net original diff is empty", () => {
  assert.equal(needsWorkflowGrant({ files: [], tree: [] }, { tree: [{ path: ".github/workflows/check.yml", mode: "100644", type: "blob", sha: "a".repeat(40) }] }), true);
  assert.equal(needsWorkflowGrant({ files: [], tree: [] }, { tree: [] }), false);
});
