import { posix } from "node:path";
import { dockerCommand } from "../sandbox/process.js";

type Scan = { names: string[]; files: Record<string, string>; rules: string[] };
export type ScanWorkspace = (files: string[], root: boolean, signal?: AbortSignal) => Promise<Scan>;

// Runs inside the active container. No project imports, shell evaluation or host path reads.
// Open each component relative to the pinned parent directory, including for a racing rename.
const scanScript = String.raw`
const fs = require("node:fs"), c = fs.constants;
const { files, root } = JSON.parse(fs.readFileSync(0, "utf8"));
function inspect(path, directory, length = 4096) {
  let fd;
  try {
    fd = fs.openSync("/workspace", c.O_DIRECTORY | c.O_NOFOLLOW);
    const parts = path ? path.split("/") : [];
    for (const [i, name] of parts.entries()) {
      if (!name || name === "." || name === "..") return;
      const next = fs.openSync("/proc/self/fd/" + fd + "/" + name,
        c.O_RDONLY | c.O_NONBLOCK | c.O_NOFOLLOW | (directory || i < parts.length - 1 ? c.O_DIRECTORY : 0));
      fs.closeSync(fd);
      fd = next;
    }
    if (directory) return fs.readdirSync("/proc/self/fd/" + fd).sort();
    if (!fs.fstatSync(fd).isFile()) return;
    const bytes = Buffer.alloc(length);
    const n = fs.readSync(fd, bytes, 0, length, 0);
    return bytes.toString("utf8", 0, n);
  } catch {} finally { if (fd !== undefined) fs.closeSync(fd); }
}
const names = root ? (inspect("", true) || []).filter(n =>
  !n.startsWith(".") && n !== "node_modules" && n.length <= 100).slice(0, 80) : [];
const rules = root ? (inspect(".zuse/rules", true) || []).filter(n =>
  /^[\w.-]{1,80}\.md$/.test(n)).slice(0, 16).map(n => ".zuse/rules/" + n) : [];
const result = {};
for (const path of rules) result[path] = inspect(path, false, 512);
for (const path of files) result[path] = inspect(path, false, path === "package.json" ? 65536 : 4096);
console.log(JSON.stringify({ names, files: result, rules }));
`;

export function sandboxScan(container: () => string): ScanWorkspace {
  return async (files, root, signal) => JSON.parse(await dockerCommand(
    ["exec", "-i", container(), "node", "-e", scanScript],
    { input: JSON.stringify({ files, root }), signal, timeoutMs: 5000, maxBytes: 1024 * 1024 }));
}

function overview({ names, files }: Scan) {
  const has = (name: string) => names.includes(name);
  const stack = Object.entries({ "package.json": "Node", "tsconfig.json": "TypeScript", "pyproject.toml": "Python",
    "requirements.txt": "Python", "Cargo.toml": "Rust", "go.mod": "Go", "pom.xml": "Java" })
    .filter(([name]) => has(name)).map(([, value]) => value);
  const manager = has("pnpm-lock.yaml") ? "pnpm" : has("yarn.lock") ? "yarn" :
    has("bun.lock") || has("bun.lockb") ? "bun" : has("package.json") ? "npm" : undefined;
  let scripts: string[] = [];
  try {
    const parsed = JSON.parse(files["package.json"] ?? "{}");
    scripts = Object.keys(parsed.scripts ?? {}).filter(name => /^(build|test|lint|check|typecheck|dev|start)(:[\w-]+)?$/.test(name))
      .slice(0, 10).map(name => manager + " run " + name);
  } catch { /* Partial or malformed manifest. */ }
  return { stack: [...new Set(stack)], manager, scripts, topLevel: names.join(" ").slice(0, 450) };
}

function patterns(text: string) {
  const header = /^---\r?\npaths:\s*([^\r\n]+)\r?\n---(?:\r?\n|$)/.exec(text)?.[1];
  return header?.split(",").map(p => p.trim()).filter(p =>
    /^[\w./*-]{1,120}$/.test(p) && (p.match(/\*/g)?.length ?? 0) <= 6).slice(0, 6) ?? [];
}

export class ProjectContext {
  private root?: ReturnType<typeof overview>;
  private rules = new Map<string, string[]>();
  private loaded = new Map<string, string>();
  private active = new Set<string>();
  constructor(private scan: ScanWorkspace) {}

  async start(signal?: AbortSignal) {
    this.root = undefined;
    this.rules.clear();
    this.loaded.clear();
    this.active.clear();
    const scan = await this.scan(["ZUSE.md", "package.json"], true, signal);
    this.root = overview(scan);
    this.loaded.set("ZUSE.md", scan.files["ZUSE.md"] ?? "");
    for (const file of scan.rules) {
      const paths = patterns(scan.files[file] ?? "");
      if (paths.length) this.rules.set(file, paths);
    }
  }

  async focus(raw: string, signal?: AbortSignal) {
    const absolute = posix.resolve("/workspace", raw);
    if (!absolute.startsWith("/workspace/") || raw.includes("\0")) return;
    const path = absolute.slice(11);
    const files: string[] = [];
    let parent = posix.dirname(path);
    while (parent !== "." && files.length < 6) {
      files.push(parent + "/ZUSE.md");
      parent = posix.dirname(parent);
    }
    for (const [rule, paths] of this.rules) {
      if (paths.some(pattern => posix.matchesGlob(path, pattern))) files.push(rule);
    }
    const missing = files.filter(file => !this.loaded.has(file));
    if (missing.length) {
      const scan = await this.scan(missing, false, signal);
      for (const file of missing) this.loaded.set(file, scan.files[file] ?? "");
    }
    for (const file of files.reverse()) {
      if (!this.loaded.get(file)) continue;
      this.active.delete(file);
      this.active.add(file);
    }
  }

  describe() {
    if (!this.root) return { discovery: "Unavailable. Inspect the workspace with tools." };
    const scoped = [...this.active].reverse().slice(0, 4).map(file => [file, this.loaded.get(file)!.slice(0, 700)]);
    return { ...this.root, rules: [...this.rules.keys()], rootGuide: this.loaded.get("ZUSE.md")?.slice(0, 1400), scoped };
  }
}
