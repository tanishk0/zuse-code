// Coordinates durable Pi history, paired workspace checkpoints, and recovery without replaying interrupted runs.
import { randomUUID } from "node:crypto";
import type { ImageContent, StreamFunction } from "@earendil-works/pi-ai";
import { parseSessionEntries, SessionManager, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createMinimalAgent, inspectionTools } from "../agent.js";
import { delegateTool, type Delegation } from "../tools/delegate.js";
import type { AgentConfig } from "../config.js";
import { redact, type AgentEvent, type RunStatus } from "../events.js";
import type { SandboxCache } from "../sandbox/cache.js";
import { dockerCommand } from "../sandbox/process.js";
import { DockerSandbox } from "../sandbox/docker.js";
import { sandboxScan } from "../context/project.js";
import type { Notes } from "../context/memory.js";
import type { ShellGateway } from "../sandbox/shell.js";
import type { HistoryEntry, SessionPersistence } from "./store.js";

export function canPark(status: RunStatus) {
  return status === "completed" || status === "timed_out" || status === "waiting_for_user";
}

export interface SessionOptions {
  shared?: Notes;
  gateway?: ShellGateway;
  store: SessionPersistence;
  cache?: SandboxCache;
  executionToken?: string; beforeTool?: () => Promise<void>;
  modelStream?: StreamFunction;
  delegation?: Delegation;
  trustedTools?: ToolDefinition[]; shouldPause?: () => boolean;
}
export class SavedSession {
  private sandbox?: DockerSandbox;
  private agent?: Awaited<ReturnType<typeof createMinimalAgent>>;
  private manager?: SessionManager;
  private initial?: Awaited<ReturnType<SessionPersistence["resume"]>>;
  private active = false;
  private closed = false;
  private closing = false;
  private checkpointFailed = false;
  private workspaceDirty = false;
  private interrupted = new AbortController();
  private recovered = false;
  private savedLeaf: string | null = null;
  private checkpointLeaf: string | null = null;
  private lane: Promise<unknown> = Promise.resolve();
  private constructor(readonly store: SessionPersistence, private readonly config: AgentConfig, private options: SessionOptions) {}
  get id() { return this.store.state.id; }
  get containerName() { return this.sandbox?.name; }
  async saveAsset(file: string, bytes: Buffer) {
    if (!this.sandbox || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/.test(file)) throw new Error("Use a plain filename.");
    await this.options.beforeTool?.();
    await this.checkpoint("before downloadAsset");
    this.workspaceDirty = true;
    await dockerCommand(["exec", "-i", this.sandbox.name, "node", "-e",
      "const fs=require('fs'); fs.writeFileSync(process.argv[1],fs.readFileSync(0),{flag:'wx'})", "/workspace/" + file], { input: bytes });
  }
  private pendingEntries() {
    const manager = this.manager!;
    const entries: HistoryEntry[] = [];
    // Follow Pi's active branch only as far as the last successful write.
    let id = manager.getLeafId();
    while (id !== this.savedLeaf) {
      const entry = id && manager.getEntry(id);
      if (!entry) throw new Error("Missing Pi history ancestor.");
      let saved = entry;
      // The live model sees the viewport. Checkpoints only need the tool's text.
      if (entry?.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "browser_screenshot") {
        const message = entry.message;
        saved = { ...entry, message: { ...message, content: message.content.filter(part => part.type === "text") } };
      }
      entries.push({ head: entry.id, entry: redact(JSON.stringify(saved), this.config.apiKey) + "\n" });
      id = entry.parentId;
    }
    return entries.reverse();
  }
  private async saveRunHistory() {
    const entries = this.pendingEntries();
    await this.store.writeRunHistory(entries);
    this.savedLeaf = entries.at(-1)?.head ?? this.savedLeaf;
  }
  private exclusive<T>(action: () => Promise<T>): Promise<T> {
    const pending = this.lane.then(action);
    this.lane = pending.catch(() => {});
    return pending;
  }
  static async open(config: AgentConfig, id: string, options: SessionOptions) {
    const { store } = options;
    if (store.state.id !== id) { await store.close(); throw new Error("Session store identity does not match."); }
    // Files/history belong to the session; endpoint, model and credentials belong to this run.
    const session = new SavedSession(store, { ...config }, options);
    try {
      session.initial = await store.resume();
      await DockerSandbox.removeSessionContainer(id, options.executionToken);
      if (store.state.lastRun?.status === "running") {
        store.state.lastRun.status = "failed";
        store.state.lastRun.endedAt = new Date().toISOString();
        store.state.lastRun.error = "Execution was interrupted; no commands were replayed.";
        store.state.recovery = `Previous run was interrupted. Files and agent context are restored from checkpoint ${store.state.checkpoint!.createdAt}. Later edits may be lost; the interrupted transcript is retained separately.`;
        await store.save();
      }
      // Opening/listing history needs no live sandbox. Provision only for the next instruction.
      return session;
    } catch (error) { await session.close(); throw error; }
  }
  private async provision(saved: Awaited<ReturnType<SessionPersistence["resume"]>>) {
    const sandbox = this.options.cache ? await this.options.cache.take(saved.checkpoint.id, saved.archive)
      : await DockerSandbox.create(undefined, { sessionId: this.id, archive: await saved.archive(), executionToken: this.options.executionToken });
    try {
      sandbox.bindGateway(this.options.gateway);
      if (this.options.cache) await sandbox.trackDependencies();
      this.workspaceDirty = false;
      return sandbox;
    } catch (error) { await sandbox.dispose(); throw error; }
  }

  private sessionTools() {
    // Pi keeps these definitions across tool calls. Rebind their implementations
    // after replacing a container, including the readers shared with delegates.
    let current = this.sandbox!.toolDefinitions(this.options.gateway);
    return current.map(tool => ({ ...tool, execute: async (...args: Parameters<typeof tool.execute>) => {
      await this.options.beforeTool?.();
      const signal = args[2];
      let checkpoint: string | undefined;
      try {
        if (["write", "edit", "installDependencies", "browser_open"].includes(tool.name)) {
          await this.checkpoint("before " + tool.name);
          checkpoint = this.store.state.checkpoint!.id;
        }
        signal?.throwIfAborted();
        if (!inspectionTools.includes(tool.name)) this.workspaceDirty = true;
        return await current.find(candidate => candidate.name === tool.name)!.execute(...args);
      } catch (error) {
        const sandbox = this.sandbox!;
        if (!sandbox.unavailable) throw error;
        const detail = error instanceof Error ? error.message : "Sandbox unavailable.";
        // Only roll back a single tool with a matching pre-call checkpoint.
        // Shell commands can have unsaved effects and must never be replayed.
        if (checkpoint && !this.recovered && !signal?.aborted) {
          this.recovered = true;
          try {
            await this.options.beforeTool?.();
            await sandbox.dispose();
            const saved = await this.store.resume();
            if (saved.checkpoint.id !== checkpoint) throw new Error("Checkpoint changed during recovery.");
            await this.options.beforeTool?.();
            signal?.throwIfAborted();
            this.sandbox = await this.provision(saved);
            current = this.sandbox.toolDefinitions(this.options.gateway);
          } catch (cause) {
            const failure = detail + " Workspace restoration failed. " + (cause instanceof Error ? cause.message : "");
            this.interrupted.abort(failure);
            throw new Error(failure, { cause });
          }
          throw new Error(detail + " Restored the workspace from immediately before this tool in a fresh sandbox. The tool was not replayed. Shell sessions and previews ended. Check dependencies before continuing.", { cause: error });
        }
        this.interrupted.abort(detail);
        throw error;
      }
    } }));
  }

  private async start() {
    if (this.agent) {
      if (await this.sandbox!.healthy()) return;
      this.agent.dispose(); this.agent = undefined;
      await this.sandbox!.dispose(); this.sandbox = undefined;
    }
    this.store.assertOwned();
    const saved = this.initial ?? await this.store.resume();
    this.initial = undefined;
    this.sandbox = await this.provision(saved);
    try {
      this.manager = SessionManager.inMemory(this.store.directory, undefined,
        parseSessionEntries(saved.history));
      this.savedLeaf = this.checkpointLeaf = this.manager.getLeafId();
      if (this.store.state.recovery) {
        this.manager.appendCustomMessageEntry("recovery", this.store.state.recovery, true);
      }
      const shell = this.sandbox.shellReady ? "Persistent Bash resumed. Check pwd before using relative paths." : "No idle Bash. New shells start in /workspace.";
      this.manager.appendCustomMessageEntry("resume", `Files and context restored together from ${saved.checkpoint.createdAt}. Completed actions in this history are already reflected in these files. Verify interrupted work before retrying. ${shell} Open shell session IDs: ${this.sandbox.shellIds.join(", ") || "none"}.`, false);
      const tools = this.sessionTools();
      const trusted = [...this.options.trustedTools ?? []];
      if (this.options.delegation) trusted.push(delegateTool(this.config, this.store.directory, tools, this.options.delegation));
      this.agent = await createMinimalAgent(this.config, this.store.directory,
        { tools, toolWorkspace: "/workspace", shared: this.options.shared, scan: sandboxScan(() => this.sandbox!.name) }, {
          manager: this.manager,
          onHistory: () => this.saveRunHistory(),
        }, this.options.modelStream, { tools: trusted, shouldPause: this.options.shouldPause });
    } catch (error) { await this.sandbox.dispose(); this.sandbox = undefined; throw error; }
  }
  private async checkpoint(reason: string) {
    if (!this.sandbox) throw new Error("Cannot checkpoint without a sandbox.");
    try {
      const leaf = this.manager!.getLeafId();
      // A server or interactive command may have written since the previous save.
      if (this.sandbox.hasServices) this.workspaceDirty = true;
      if (!this.workspaceDirty && leaf === this.checkpointLeaf) return;
      await this.store.commit(this.pendingEntries(), reason, path => this.sandbox!.checkpoint(path), this.workspaceDirty, this.agent?.notesHead());
      this.workspaceDirty = false;
      this.savedLeaf = this.checkpointLeaf = leaf;
      this.checkpointFailed = false;
    } catch (error) { this.checkpointFailed = true; throw error; }
  }
  async prompt(instruction: string, onEvent: (event: AgentEvent) => void, signal?: AbortSignal, runId?: string, images?: ImageContent[]): Promise<RunStatus> {
    if (this.closed || this.closing || this.active) throw new Error("Session is closed or already executing a run.");
    if (!instruction.trim()) throw new Error("Instruction must not be empty.");
    this.active = true;
    return this.exclusive(async () => {
      try {
        this.store.assertOwned();
        await this.start();
        const { apiKey: _key, ...model } = this.config;
        this.store.state.model = model;
        this.store.state.lastRun = { id: runId ?? randomUUID(), instruction, status: "running", startedAt: new Date().toISOString() };
        await this.store.save();
        await this.saveRunHistory();
        this.recovered = false;
        this.interrupted = new AbortController();
        const interruption = this.interrupted.signal;
        let runError: string | undefined;
        let status = await this.agent!.prompt(instruction, (event) => {
          // Announce completion only after durable workspace/history commit succeeds.
          if (event.type === "run.finished") runError = event.error;
          else onEvent(event);
        }, signal ? AbortSignal.any([signal, interruption]) : interruption, images);
        if (runError) this.manager!.appendCustomMessageEntry("run_outcome", `The previous run ended with status ${status}: ${runError} The task may still be unfinished. Preserve completed work and address this blocker or change approach before retrying the same action.`, false);
        if (interruption.aborted || this.sandbox!.unavailable) {
          status = signal?.aborted ? "cancelled" : "failed";
          runError = redact(interruption.reason ?? "Sandbox unavailable.", this.config.apiKey) + " Continue in this session from the last saved checkpoint. Later edits may be lost.";
          this.store.state.recovery = runError;
          this.workspaceDirty = false;
        } else {
          try {
            await this.sandbox!.stopBackgroundJobs();
            // Freeze before saving so a waiting shell cannot outpace the checkpoint.
            if (this.options.cache && canPark(status)) await this.sandbox!.freeze();
            await this.checkpoint(`run ${status}`);
            delete this.store.state.recovery;
          } catch {
            status = "failed";
            runError = "Checkpoint failed; later edits are not committed.";
            this.store.state.recovery = runError;
          }
        }
        this.store.state.lastRun.status = status;
        this.store.state.lastRun.endedAt = new Date().toISOString();
        if (runError) this.store.state.lastRun.error = runError;
        await this.store.save();
        onEvent({ type: "run.finished", status, ...(runError ? { error: runError } : {}) });
        return status;
      } catch (error) {
        if (this.store.state.lastRun?.status === "running") {
          this.store.state.lastRun.status = "failed";
          this.store.state.lastRun.error = error instanceof Error ? error.message : "Session execution failed.";
          this.store.state.lastRun.endedAt = new Date().toISOString();
          await this.store.save();
        }
        throw error;
      } finally { this.active = false; }
    });
  }
  close(park = false) {
    if (this.active) return Promise.reject(new Error("Stop the active run before closing the session."));
    this.closing = true;
    return this.exclusive(async () => {
      if (this.closed) return;
      let saveError: unknown;
      try { if (this.sandbox && !this.sandbox.unavailable && (this.workspaceDirty || this.checkpointFailed)) await this.checkpoint("app shutdown"); }
      catch (error) { saveError = error; }
      this.closed = true;
      this.agent?.dispose(); this.agent = undefined;
      try {
        if (!saveError && park && this.options.cache && this.sandbox) {
          await this.options.beforeTool?.();
          await this.options.cache.park(this.sandbox, this.store.state.checkpoint!.id);
        } else if (!saveError) await this.sandbox?.dispose();
        if (!saveError) this.sandbox = undefined;
      } finally { await this.store.close(); }
      if (saveError) throw new Error(`Checkpoint failed; container ${this.sandbox?.name} was retained for inspection. Last committed checkpoint is unchanged. ${saveError instanceof Error ? saveError.message : ""}`);
    });
  }
}
