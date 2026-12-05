// Stores immutable workspace/history checkpoints and atomically commits session metadata under an exclusive local lock.
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { lock } from "proper-lockfile";
import type { AgentConfig } from "../config.js";
import type { RunStatus } from "../events.js";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export interface Checkpoint {
  id: string; createdAt: string; reason: string; workspaceHash: string; historyHash: string;
}
export interface SavedState {
  version: 1; id: string; createdAt: string; updatedAt: string;
  model: Omit<AgentConfig, "apiKey">; checkpoint?: Checkpoint;
  lastRun?: { id: string; status: RunStatus | "queued" | "running" | "continued"; instruction?: string; startedAt: string; endedAt?: string; error?: string };
  recovery?: string;
}

export interface SessionPersistence {
  readonly directory: string; state: SavedState;
  assertOwned(): void;
  save(): Promise<void>;
  committed(): Promise<{ archive: string; history: string; checkpoint: Checkpoint }>;
  commit(history: string, reason: string, saveWorkspace: (path: string) => Promise<void>): Promise<Checkpoint>;
  writeRunHistory(history: string): Promise<void>;
  readRunHistory(id: string): Promise<string | undefined>;
  close(): Promise<void>;
}

export function sessionDirectory(root: string, id: string) {
  if (!uuid.test(id)) throw new Error("Use a complete valid session UUID.");
  return join(resolve(root), id);
}

export async function atomicWrite(path: string, data: string) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const file = await open(temporary, "wx", 0o600);
    try { await file.writeFile(data); await file.sync(); } finally { await file.close(); }
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

export async function fileHash(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

export class SessionStore {
  private release!: () => Promise<void>;
  private compromised?: Error;
  private closed = false;
  private constructor(readonly directory: string, public state: SavedState) {}

  static async create(root: string, config: AgentConfig) {
    const id = randomUUID();
    const directory = sessionDirectory(root, id);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const { apiKey: _key, ...model } = config;
    const now = new Date().toISOString();
    const store = new SessionStore(directory, { version: 1, id, createdAt: now, updatedAt: now, model });
    await store.acquire();
    try { await store.save(); return store; } catch (error) { await store.close(); throw error; }
  }

  static async read(root: string, id: string): Promise<SavedState> {
    const state = JSON.parse(await readFile(join(sessionDirectory(root, id), "state.json"), "utf8")) as SavedState;
    if (state.version !== 1 || state.id !== id || !state.model ||
        (state.checkpoint && !uuid.test(state.checkpoint.id)) || (state.lastRun && !uuid.test(state.lastRun.id))) {
      throw new Error("Invalid session metadata; refusing to restore it.");
    }
    return state;
  }

  static async list(root: string) {
    await mkdir(root, { recursive: true, mode: 0o700 });
    const states: SavedState[] = [];
    for (const name of await readdir(root)) if (uuid.test(name)) {
      try { states.push(await this.read(root, name)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    return states.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  static async open(root: string, id: string) {
    const directory = sessionDirectory(root, id);
    // Read again after taking the lock; a preceding owner may have just committed.
    const store = new SessionStore(directory, await this.read(root, id));
    await store.acquire();
    try { store.state = await this.read(root, id); return store; }
    catch (error) { await store.close(); throw error; }
  }

  private async acquire() {
    this.release = await lock(this.directory, {
      stale: 10000, update: 2000, retries: 0,
      onCompromised: (error) => { this.compromised = error; },
    });
  }
  assertOwned() {
    if (this.closed) throw new Error("Session storage is closed.");
    if (this.compromised) throw new Error("Session storage lock was lost; stop and reopen the session.");
  }
  async save() {
    this.assertOwned();
    this.state.updatedAt = new Date().toISOString();
    await atomicWrite(join(this.directory, "state.json"), JSON.stringify(this.state, null, 2));
  }
  archivePath(id: string) {
    if (!uuid.test(id)) throw new Error("Invalid checkpoint ID.");
    return join(this.directory, `${id}.tar`);
  }
  historyPath(id: string) {
    if (!uuid.test(id)) throw new Error("Invalid checkpoint ID.");
    return join(this.directory, `${id}.jsonl`);
  }
  async committed() {
    this.assertOwned();
    const checkpoint = this.state.checkpoint;
    if (!checkpoint) throw new Error("Session has no valid checkpoint; original workspace import is required.");
    const archive = this.archivePath(checkpoint.id);
    const history = this.historyPath(checkpoint.id);
    if (await fileHash(archive) !== checkpoint.workspaceHash || await fileHash(history) !== checkpoint.historyHash) {
      throw new Error("Checkpoint integrity check failed; no files or commands were restored.");
    }
    return { archive, history: await readFile(history, "utf8"), checkpoint };
  }
  async commit(history: string, reason: string, saveWorkspace: (path: string) => Promise<void>) {
    this.assertOwned();
    const id = randomUUID();
    const archive = this.archivePath(id);
    const historyPath = this.historyPath(id);
    let committed = false;
    try {
      await saveWorkspace(archive);
      const file = await open(archive, "r+");
      try { await file.sync(); } finally { await file.close(); }
      await atomicWrite(historyPath, history);
      const checkpoint: Checkpoint = { id, createdAt: new Date().toISOString(), reason,
        workspaceHash: await fileHash(archive), historyHash: await fileHash(historyPath) };
      this.assertOwned();
      const previous = this.state.checkpoint;
      this.state.checkpoint = checkpoint;
      try { await this.save(); committed = true; }
      catch (error) { this.state.checkpoint = previous; throw error; }
      return checkpoint;
    } finally {
      if (!committed) await Promise.all([rm(archive, { force: true }), rm(historyPath, { force: true })]);
    }
  }
  async writeRunHistory(history: string) {
    this.assertOwned();
    const run = this.state.lastRun;
    if (run) await atomicWrite(join(this.directory, `run-${run.id}.jsonl`), history);
  }
  async readRunHistory(id: string) {
    if (!uuid.test(id)) throw new Error("Invalid run ID.");
    try { return await readFile(join(this.directory, `run-${id}.jsonl`), "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    await this.release();
  }
}
