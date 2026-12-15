// Bare private repository. Never check out untrusted workspace files on the host.
import { execFile, spawn } from "node:child_process";
import { transferTimeout } from "../../docker/sandbox/limits.js";
import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { importTree, restoreTree, type RecordLayout } from "./workspace-tree.js";
import { fileHash } from "./store.js";

const run = promisify(execFile);
type Bundle = { id: string; workspace_key: string; bundle_hash: string };

export class WorkspaceBundles {
  private commits = new Map<string, string>();
  constructor(private directory: string) {}

  private options() {
    const { PATH, SystemRoot, TEMP, TMP } = process.env;
    return { cwd: this.directory, windowsHide: true, timeout: transferTimeout, maxBuffer: 64 * 1024 * 1024,
      env: { PATH, SystemRoot, TEMP, TMP, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_DIR: join(this.directory, "versions.git"), GIT_AUTHOR_NAME: "Zuse", GIT_COMMITTER_NAME: "Zuse",
        GIT_AUTHOR_EMAIL: "checkpoint@localhost", GIT_COMMITTER_EMAIL: "checkpoint@localhost" } };
  }
  private async git(...args: string[]) {
    return (await run("git", args, this.options())).stdout.trim();
  }

  // Shorten the chain only as far as we can without repacking existing file
  // blobs. Reachability grows monotonically along the checkpoint ancestry.
  private async compactParent(chain: string[], tip: string) {
    const files = new Set((await this.git("ls-tree", "-r", "--format=%(objectname)", "refs/heads/snapshot", "--", "files")).split("\n"));
    let lo = 0, hi = chain.length - 1;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      const base = this.commits.get(chain[mid]!)!;
      const lost = await this.git("rev-list", "--objects", "--no-object-names", tip, "^" + base);
      if (lost.split("\n").some(hash => files.has(hash))) lo = mid + 1;
      else hi = mid;
    }
    return chain[lo]!;
  }

  async save(id: string, file: string, chain: string[] = []) {
    let parent = chain.at(-1);
    let base = parent && this.commits.get(parent);
    if (parent && !base) throw new Error("Checkpoint parent is unavailable.");
    if (!base) await this.git("init", "--bare", "--template=");
    const child = spawn("git", ["fast-import", "--quiet", "--force", "--done"], this.options());
    await Promise.all([pipeline(importTree(file, id, base), child.stdin), finished(child)]);
    let commit = await this.git("rev-parse", "refs/heads/snapshot");
    if (base && chain.length >= 10) {
      parent = await this.compactParent(chain, base);
      if (parent !== chain.at(-1)) {
        base = this.commits.get(parent)!;
        commit = await this.git("commit-tree", commit + "^{tree}", "-p", base, "-m", id);
      }
    }
    await this.git("update-ref", "HEAD", commit);
    const bundle = join(this.directory, id + ".bundle");
    await this.git("bundle", "create", bundle, "HEAD", ...(base ? ["^" + base] : []));
    this.commits.set(id, commit);
    return { bundle, parent };
  }

  commitId(id: string) { return this.commits.get(id); }
  has(id: string) { return this.commits.has(id); }

  async load(chain: Bundle[], download: (key: string, file: string) => Promise<void>) {
    if (!this.commits.size) await this.git("init", "--bare", "--template=");
    for (const row of chain) {
      if (this.has(row.id)) continue;
      const file = join(this.directory, row.id + ".bundle");
      try {
        await download(row.workspace_key, file);
        if (await fileHash(file) !== row.bundle_hash) throw new Error("Checkpoint bundle integrity check failed.");
        const result = await this.git("bundle", "unbundle", file);
        const commit = result.split(" ")[0]!;
        await this.git("update-ref", "HEAD", commit);
        this.commits.set(row.id, commit);
      } finally { await rm(file, { force: true }); }
    }
  }

  async extract(id: string, file: string) {
    const commit = this.commits.get(id)!;
    const target = () => createWriteStream(file, { flags: "wx", mode: 0o600 });
    if ((await this.git("ls-tree", "--name-only", commit)) === "workspace.tar") {
      const legacy = spawn("git", ["cat-file", "blob", commit + ":workspace.tar"], this.options());
      await Promise.all([pipeline(legacy.stdout, target()), finished(legacy)]);
      return;
    }
    const layout: RecordLayout[] = JSON.parse(await this.git("cat-file", "blob", commit + ":layout"));
    const child = spawn("git", ["cat-file", "--batch=blob"], this.options());
    const requests = layout.filter(row => row.path).map(row => commit + ":" + row.path + "\n");
    await Promise.all([pipeline(requests, child.stdin), pipeline(restoreTree(child.stdout, layout), target()), finished(child)]);
  }
}

function finished(child: ReturnType<typeof spawn>) {
  let error = "";
  child.stderr?.on("data", chunk => { error = (error + chunk).slice(-1000); });
  return new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", code => code === 0 ? resolve() : reject(new Error("Git checkpoint failed: " + error)));
  });
}
