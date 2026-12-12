// Git sees only one opaque blob. Never extract a workspace or run its Git configuration on the host.
import { execFile, spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { fileHash } from "./store.js";

const run = promisify(execFile);
type Bundle = { id: string; workspace_key: string; bundle_hash: string };

export class WorkspaceBundles {
  private commits = new Map<string, string>();
  constructor(private directory: string) {}

  private options() {
    const { PATH, SystemRoot, TEMP, TMP } = process.env;
    return { cwd: this.directory, windowsHide: true, timeout: 60000,
      env: { PATH, SystemRoot, TEMP, TMP, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_DIR: join(this.directory, "versions.git"), GIT_AUTHOR_NAME: "Zuse", GIT_COMMITTER_NAME: "Zuse",
        GIT_AUTHOR_EMAIL: "checkpoint@localhost", GIT_COMMITTER_EMAIL: "checkpoint@localhost" } };
  }
  private async git(...args: string[]) {
    return (await run("git", args, this.options())).stdout.trim();
  }

  async save(id: string, file: string, parent?: string) {
    const base = parent && this.commits.get(parent);
    if (parent && !base) throw new Error("Checkpoint parent is unavailable.");
    if (!base) await this.git("init", "--bare", "--template=");
    const blob = await this.git("hash-object", "-w", "--no-filters", file);
    await this.git("update-index", "--add", "--cacheinfo", "100644", blob, "workspace.tar");
    const tree = await this.git("write-tree");
    const commit = await this.git("commit-tree", tree, "-m", id, ...(base ? ["-p", base] : []));
    await this.git("update-ref", "HEAD", commit);
    const bundle = join(this.directory, id + ".bundle");
    await this.git("bundle", "create", bundle, "HEAD", ...(base ? ["^" + base] : []));
    this.commits.set(id, commit);
    return bundle;
  }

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
    const child = spawn("git", ["cat-file", "blob", this.commits.get(id) + ":workspace.tar"], this.options());
    await Promise.all([
      pipeline(child.stdout, createWriteStream(file, { flags: "wx", mode: 0o600 })),
      new Promise<void>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", code => code === 0 ? resolve() : reject(new Error("Cannot restore Git checkpoint.")));
      }),
    ]);
  }
}
