// Exports files without Git metadata and builds reviews in a clean offline repository; never executes repository scripts or hooks.
import { spawn } from "node:child_process";
import { lstat, readdir, readFile, readlink, mkdir, writeFile, symlink, rm } from "node:fs/promises";
import { posix } from "node:path";
import { createInterface } from "node:readline";
import { source } from "./limits.ts";
const root = "/workspace";
const env = { PATH: process.env.PATH, HOME: "/tmp", LANG: "C.UTF-8", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_LFS_SKIP_SMUDGE: "1", GIT_TERMINAL_PROMPT: "0" };
async function git(args: string[], input?: string, max = 24 * 1024 * 1024): Promise<Buffer> {
  return new Promise((accept, reject) => {
    const child = spawn("git", ["-c", "core.hooksPath=/opt/zuse-tools/no-hooks", "-c", "core.autocrlf=false", "-c", "core.quotePath=false", "-c", "diff.external=", "-c", "core.protectNTFS=true", ...args], { cwd: root, env, stdio: ["pipe", "pipe", "pipe"] });
    const chunks: Buffer[] = []; let size = 0, error = "";
    child.stdout.on("data", (chunk: Buffer) => { size += chunk.length; if (size > max) child.kill("SIGKILL"); else chunks.push(chunk); });
    child.stderr.on("data", (chunk: Buffer) => { error = (error + chunk.toString()).slice(-1000); });
    child.stdin.on("error", () => {}); child.once("error", reject);
    child.once("close", (code) => code === 0 && size <= max ? accept(Buffer.concat(chunks)) : reject(new Error(`Review Git operation failed or exceeded its limit: ${error}`)));
    child.stdin.end(input);
  });
}
function validPath(path: string) {
  if (!path || path.startsWith("/") || path.includes("\0") || path.split("/").some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) throw new Error("Unsupported review file path.");
  return posix.join(root, path);
}
async function exportFiles(validateOnly = false) {
  let files = 0, bytes = 0;
  async function walk(relative: string) {
    const entries = await readdir(posix.join(root, relative), { withFileTypes: true, encoding: "buffer" });
    for (const entry of entries) {
      const name = entry.name.toString("utf8");
      if (!Buffer.from(name).equals(entry.name)) throw new Error("Review paths must use UTF-8.");
      if (!relative && name === ".git") continue;
      const path = relative ? `${relative}/${name}` : name, target = validPath(path), info = await lstat(target);
      if (++files > source.entries) throw new Error("Workspace exceeds 50,000 filesystem entries.");
      let data: object;
      if (info.isDirectory()) { data = { path, kind: "directory" }; }
      else if (info.isSymbolicLink()) data = { path, kind: "symlink", target: await readlink(target) };
      else if (info.isFile()) {
        bytes += info.size; if (info.size > source.file || bytes > source.bytes) throw new Error("Workspace exceeds 16 MiB/file or 512 MiB total.");
        if (validateOnly) continue;
        data = { path, kind: "file", executable: Boolean(info.mode & 0o111), content: (await readFile(target)).toString("base64") };
      } else throw new Error("Review cannot include special filesystem entries.");
      if (!validateOnly && !process.stdout.write(JSON.stringify(data) + "\n")) await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
      if (info.isDirectory()) await walk(path);
    }
  }
  await walk("");
}
async function importFiles() {
  // This directory is a disposable container workspace, never a host path.
  for (const name of await readdir(root)) if (name !== ".git") await rm(posix.join(root, name), { recursive: true, force: true });
  let files = 0, bytes = 0;
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    if (line.length > 24 * 1024 * 1024 || ++files > source.entries) throw new Error("Review transfer exceeds its bounds.");
    const item = JSON.parse(line), path = validPath(item.path);
    // Parent directories must be actual directories, never links supplied by the workspace.
    let parent = root;
    for (const part of item.path.split("/").slice(0, -1)) {
      parent = posix.join(parent, part); await mkdir(parent, { recursive: true });
      if (!(await lstat(parent)).isDirectory()) throw new Error("Review transfer attempted to traverse a symlink.");
    }
    if (item.kind === "directory") await mkdir(path);
    else if (item.kind === "symlink") { if (typeof item.target !== "string" || item.target.length > 4096) throw new Error("Invalid symlink."); await symlink(item.target, path); }
    else if (item.kind === "file") {
      const content = Buffer.from(item.content, "base64"); bytes += content.length;
      if (content.length > source.file || bytes > source.bytes) throw new Error("Review content exceeds its limits.");
      await writeFile(path, content, { flag: "wx", mode: item.executable ? 0o755 : 0o644 });
    } else throw new Error("Invalid review transfer entry.");
  }
}
async function build(sourceBase?: string) {
  let base = sourceBase;
  if (!base) {
    await git(["init", "-q"]); await git(["add", "-A"]);
    await git(["-c", "user.name=Zuse Code", "-c", "user.email=zuse@users.noreply.github.com", "commit", "--allow-empty", "-qm", "Initial workspace"]);
    base = (await git(["rev-parse", "HEAD"])).toString().trim();
  }
  if (!/^[0-9a-f]{40}$/.test(base)) throw new Error("Invalid review baseline.");
  if ((await git(["rev-parse", "HEAD"])).toString().trim() !== base) throw new Error("Trusted baseline does not match the repository's selected commit.");
  const tree = (await git(["ls-tree", "-rz", "--full-tree", base])).toString();
  if (tree.split("\0").some((entry) => entry.startsWith("160000 "))) throw new Error("Reviewing Git submodules is not supported yet.");
  return base;
}
async function finish(base: string) {
  if (!/^[0-9a-f]{40}$/.test(base)) throw new Error("Invalid baseline.");
  await git(["add", "-A"]);
  const treeSha = (await git(["write-tree"])).toString().trim();
  const patch = (await git(["diff", "--cached", "--binary", "--full-index", "--find-renames", "--no-ext-diff", "--no-textconv", base, "--"])).toString();
  const names = (await git(["diff", "--cached", "--name-status", "-z", "--find-renames", "--no-ext-diff", base, "--"])).toString().split("\0");
  const rawStats = (await git(["diff", "--cached", "--numstat", "-z", "--find-renames", "--no-ext-diff", "--no-textconv", base, "--"])).toString().split("\0");
  const stats = new Map<string, string[]>();
  for (let i = 0; i < rawStats.length && rawStats[i];) {
    const record = rawStats[i++]!, a = record.indexOf("\t"), b = record.indexOf("\t", a + 1);
    let path = record.slice(b + 1);
    if (!path) { i++; path = rawStats[i++]!; }
    stats.set(path, [record.slice(0, a), record.slice(a + 1, b)]);
  }
  const files: Array<{ status: string; path: string; previousPath?: string; binary: boolean; additions: number | null; deletions: number | null }> = [];
  for (let i = 0; i < names.length && names[i];) {
    const status = names[i++]!, first = names[i++]!;
    const path = status.startsWith("R") || status.startsWith("C") ? names[i++]! : first;
    const stat = stats.get(path) ?? [];
    files.push({ status, path, ...(path !== first ? { previousPath: first } : {}), binary: stat[0] === "-", additions: /^\d+$/.test(stat[0] ?? "") ? Number(stat[0]) : null, deletions: /^\d+$/.test(stat[1] ?? "") ? Number(stat[1]) : null });
  }
  const entries = (await git(["ls-tree", "-rz", "--full-tree", treeSha])).toString().split("\0").filter(Boolean).map((entry) => {
    const tab = entry.indexOf("\t"), [mode, type, sha] = entry.slice(0, tab).split(" ");
    if (!["100644", "100755", "120000"].includes(mode!) || type !== "blob") throw new Error("Unsupported Git tree entry.");
    return { mode, type, sha, path: entry.slice(tab + 1) };
  });
  const original = new Set((await git(["ls-tree", "-r", "--format=%(objectname)", base])).toString().trim().split("\n"));
  const blobs: Array<{ sha: string; content: string }> = []; let bytes = 0;
  for (const sha of new Set(entries.map((entry) => entry.sha!))) if (!original.has(sha)) {
    const content = await git(["cat-file", "blob", sha], undefined, source.file); bytes += content.length;
    if (bytes > source.file) throw new Error("Review changed content exceeds 16 MiB; export a smaller change set.");
    blobs.push({ sha, content: content.toString("base64") });
  }
  process.stdout.write(JSON.stringify({ version: 1, baseSha: base, treeSha, patch, files, tree: entries, blobs }));
}
try {
  const operation = process.argv[2];
  if (operation === "validate") await exportFiles(true);
  else if (operation === "export") await exportFiles();
  else if (operation === "import") await importFiles();
  else if (operation === "baseline") process.stdout.write(await build(process.argv[3]));
  else if (operation === "finish") await finish(process.argv[3]!);
  else throw new Error("Invalid review operation.");
} catch (error) { process.stderr.write(error instanceof Error ? error.message : "Review failed."); process.exitCode = 1; }
