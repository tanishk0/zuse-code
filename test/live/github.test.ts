// Opt-in read-only GitHub smoke test: clone a small public repository through the real importer and restore it offline.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { importRepository } from "../../src/github/checkout.js";
import { DockerSandbox } from "../../src/sandbox/docker.js";
import { dockerCommand } from "../../src/sandbox/process.js";

test("public GitHub import pins HEAD and restores a clean task branch without network or credentials", { timeout: 90000 }, async () => {
  async function metadata(path: string) {
    const response = await fetch(`https://api.github.com${path}`, { headers: { accept: "application/vnd.github+json", "user-agent": "zuse-code-tests" }, signal: AbortSignal.timeout(15000) });
    assert.equal(response.status, 200, "Public GitHub metadata request failed; check network and anonymous rate limits.");
    return await response.json() as any;
  }
  const repo = await metadata("/repos/octocat/Hello-World"), branch = await metadata(`/repos/octocat/Hello-World/branches/${encodeURIComponent(repo.default_branch)}`);
  const directory = await mkdtemp(join(tmpdir(), "zuse-live-github-"));
  let sandbox: DockerSandbox | undefined;
  const taskBranch = `zuse/${randomUUID()}`;
  try {
    const archive = join(directory, "repository.tar");
    await importRepository({ kind: "github", repoId: repo.id, fullName: repo.full_name, private: false,
      installationId: null, baseBranch: branch.name, baseSha: branch.commit.sha, taskBranch }, undefined, archive);
    sandbox = await DockerSandbox.create(undefined, { archive });
    const output = await dockerCommand(["exec", sandbox.name, "bash", "-c",
      "git rev-parse HEAD; git branch --show-current; git status --porcelain; git config --get remote.origin.pushurl; cat README"]);
    assert.match(output, new RegExp(`^${branch.commit.sha}\\r?\\n${taskBranch}\\r?\\ndisabled://approval-required\\r?\\nHello World!`));
    assert.equal((await dockerCommand(["inspect", "--format", "{{.HostConfig.NetworkMode}}", sandbox.name])).trim(), "none");
    const config = await dockerCommand(["exec", sandbox.name, "cat", "/workspace/.git/config"]);
    assert.doesNotMatch(config, /extraheader|x-access-token|authorization|credential/i);
  } finally { await sandbox?.dispose(); await rm(directory, { recursive: true, force: true }); }
});
