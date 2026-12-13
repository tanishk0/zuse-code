// Coordinates durable Pi history, paired workspace checkpoints, and recovery without replaying interrupted runs.
import { randomUUID } from "node:crypto";
import type { StreamFunction } from "@earendil-works/pi-ai";
import { parseSessionEntries, SessionManager, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createMinimalAgent } from "../agent.js";
import type { AgentConfig } from "../config.js";
import { redact, type AgentEvent, type RunStatus } from "../events.js";
import { DockerSandbox } from "../sandbox/docker.js";
import type { SessionPersistence } from "./store.js";

export interface SessionOptions {
  store: SessionPersistence;
  executionToken?: string; beforeTool?: () => Promise<void>;
  modelStream?: StreamFunction;
  trustedTools?: ToolDefinition[]; shouldPause?: () => boolean;
}
export class SavedSession {
  private sandbox?: DockerSandbox;
  private agent?: Awaited<ReturnType<typeof createMinimalAgent>>;
  private manager?: SessionManager;
  private active = false;
  private closed = false;
  private closing = false;
  private checkpointFailed = false;
  private lane: Promise<unknown> = Promise.resolve();
  private constructor(readonly store: SessionPersistence, private readonly config: AgentConfig, private options: SessionOptions) {}
  get id() { return this.store.state.id; }
  get containerName() { return this.sandbox?.name; }
  private serialize() {
    if (!this.manager) throw new Error("Pi session is not loaded.");
    const lines = [this.manager.getHeader(), ...this.manager.getEntries()].map(entry => {
      // The live model sees the viewport. Checkpoints only need the tool's text.
      if (entry?.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "browser_screenshot") {
        const message = entry.message;
        return JSON.stringify({ ...entry, message: { ...message, content: message.content.filter(part => part.type === "text") } });
      }
      return JSON.stringify(entry);
    });
    return redact(lines.join("\n") + "\n", this.config.apiKey);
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
      await store.committed();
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
  private async start() {
    if (this.agent) {
      if (await this.sandbox!.healthy()) return;
      this.agent.dispose(); this.agent = undefined;
      await this.sandbox!.dispose(); this.sandbox = undefined;
    }
    this.store.assertOwned();
    const saved = await this.store.committed();
    this.sandbox = await DockerSandbox.create(undefined, { sessionId: this.id, archive: saved.archive, executionToken: this.options.executionToken });
    try {
      this.manager = SessionManager.inMemory(this.store.directory, undefined,
        parseSessionEntries(saved.history));
      if (this.store.state.recovery) {
        this.manager.appendCustomMessageEntry("recovery", this.store.state.recovery, true);
      }
      this.manager.appendCustomMessageEntry("resume", `Workspace and conversation restored together from checkpoint ${saved.checkpoint.createdAt}. Completed actions in this history are already reflected in these files. Follow the user's current instruction and continue unfinished work; inspect current state before retrying an interrupted action. Do not restart the original task or repeat successful edits. An interrupted transcript may contain actions after this checkpoint that were not committed. The installDependencies tool is now available for public npm packages even if older turns reported installation blocked. Dependencies and .next build caches are not restored; provision dependencies from the lockfile before running builds/tests.`, false);
      const tools = this.sandbox.toolDefinitions().map((tool) => ({ ...tool, execute: async (...args: Parameters<typeof tool.execute>) => {
        await this.options.beforeTool?.();
        return tool.execute(...args);
      } }));
      this.agent = await createMinimalAgent(this.config, this.store.directory,
        { tools, toolWorkspace: "/workspace" }, {
          manager: this.manager,
          onHistory: () => this.store.writeRunHistory(this.serialize()),
          onTurnEnd: () => this.checkpoint("completed agent turn"),
        }, this.options.modelStream, { tools: this.options.trustedTools, shouldPause: this.options.shouldPause });
    } catch (error) { await this.sandbox.dispose(); this.sandbox = undefined; throw error; }
  }
  private async checkpoint(reason: string) {
    if (!this.sandbox) throw new Error("Cannot checkpoint without a sandbox.");
    try {
      await this.store.commit(this.serialize(), reason, (path) => this.sandbox!.checkpoint(path));
      this.checkpointFailed = false;
    } catch (error) { this.checkpointFailed = true; throw error; }
  }
  async prompt(instruction: string, onEvent: (event: AgentEvent) => void, signal?: AbortSignal, runId?: string): Promise<RunStatus> {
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
        await this.store.writeRunHistory(this.serialize());
        let runError: string | undefined;
        let status = await this.agent!.prompt(instruction, (event) => {
          // Announce completion only after durable workspace/history commit succeeds.
          if (event.type === "run.finished") runError = event.error;
          else onEvent(event);
        }, signal);
        if (runError) this.manager!.appendCustomMessageEntry("run_outcome", `The previous run ended with status ${status}: ${runError} The task may still be unfinished. Preserve completed work and address this blocker or change approach before retrying the same action.`, false);
        try { await this.checkpoint(`run ${status}`); }
        catch {
          status = "failed";
          runError = "Checkpoint failed; later edits are not committed.";
          this.store.state.recovery = runError;
        }
        this.store.state.lastRun.status = status;
        this.store.state.lastRun.endedAt = new Date().toISOString();
        if (runError) this.store.state.lastRun.error = runError;
        if (!this.checkpointFailed) delete this.store.state.recovery;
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
  close() {
    if (this.active) return Promise.reject(new Error("Stop the active run before closing the session."));
    this.closing = true;
    return this.exclusive(async () => {
      if (this.closed) return;
      let saveError: unknown;
      try { if (this.sandbox) await this.checkpoint("app shutdown"); }
      catch (error) { saveError = error; }
      this.closed = true;
      this.agent?.dispose(); this.agent = undefined;
      try {
        if (!saveError) { await this.sandbox?.dispose(); this.sandbox = undefined; }
      } finally { await this.store.close(); }
      if (saveError) throw new Error(`Checkpoint failed; container ${this.sandbox?.name} was retained for inspection. Last committed checkpoint is unchanged. ${saveError instanceof Error ? saveError.message : ""}`);
    });
  }
}
