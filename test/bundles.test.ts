import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { testArchive } from "./support/archive.js";
import { randomBytes } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WorkspaceBundles } from "../src/sessions/bundles.js";
import { fileHash } from "../src/sessions/store.js";

test("previous single-blob Git checkpoints still restore", async () => {
  const root = await mkdtemp(join(tmpdir(), "zuse-legacy-"));
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
    git("init", "--quiet", "--template=");
    await writeFile(join(root, "workspace.tar"), "legacy");
    git("add", "workspace.tar");
    git("-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "--quiet", "-m", "old");
    git("bundle", "create", "legacy.bundle", "HEAD");
    const path = join(root, "legacy.bundle");
    const restored = new WorkspaceBundles(root);
    await restored.load([{ id: "old", workspace_key: path, bundle_hash: await fileHash(path) }], copyFile);
    await restored.extract("old", join(root, "restored.tar"));
    assert.equal(await readFile(join(root, "restored.tar"), "utf8"), "legacy");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("private Git bundles reuse unchanged bytes and restore older workspaces after restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "zuse-bundles-"));
  try {
    const git = new WorkspaceBundles(root), file = join(root, "input.tar");
    const binary = randomBytes(1024 * 1024);
    testArchive(file, "original", binary);
    const original = await readFile(file);
    const a = await git.save("a", file);
    testArchive(file, "changed", binary);
    const changed = await readFile(file);
    const b = await git.save("b", file, "a");
    const blob = (id: string) => execFileSync("git", ["--git-dir", join(root, "versions.git"), "rev-parse",
      git.commitId(id) + ":files/binary.dat"], { encoding: "utf8" });
    assert.equal(blob("a"), blob("b"));
    const c = await git.save("c", file, "b");
    for (const path of [b, c]) assert.ok((await stat(path)).size < original.length / 10);
    const chain = await Promise.all([a, b, c].map(async (path, i) => ({
      id: "abc"[i]!, workspace_key: path, bundle_hash: await fileHash(path),
    })));
    const fresh = join(root, "fresh");
    await mkdir(fresh);
    const restored = new WorkspaceBundles(fresh);
    await restored.load(chain, copyFile);
    for (const [id, bytes] of [["c", changed], ["a", original]] as const) {
      const output = join(root, id + ".tar");
      await restored.extract(id, output);
      assert.deepEqual(await readFile(output), bytes);
    }
    // A new edit after rollback must restore without the abandoned branch.
    testArchive(file, "different change", binary);
    const d = await restored.save("d", file, "a");
    const branch = join(root, "branch");
    await mkdir(branch);
    const fork = new WorkspaceBundles(branch);
    await fork.load([chain[0]!, { id: "d", workspace_key: d, bundle_hash: await fileHash(d) }], copyFile);
    await fork.extract("d", join(root, "d.tar"));
    assert.equal(await fileHash(join(root, "d.tar")), await fileHash(file));
    await assert.rejects(restored.load([{ ...chain[0]!, id: "bad", bundle_hash: "0".repeat(64) }], copyFile), /integrity/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
