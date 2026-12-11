// Coordinates durable Pi history, paired workspace checkpoints, idle shutdown and recovery without replaying interrupted runs.
import { randomUUID } from "node:crypto";
import type { StreamFunction } from "@earendil-works/pi-ai";
import { parseSessionEntries, SessionManager, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createMinimalAgent } from "../agent.js";
import type { AgentConfig } from "../config.js";
import { redact, type AgentEvent, type RunStatus } from "../events.js";
import { DockerSandbox } from "../sandbox/docker.js";
import { SessionStore, type SessionPersistence } from "./store.js";

export interface SessionOptions {
  root?: string; idleTimeoutMs?: number; onNotice?: (message: string) => void; store?: SessionPersistence;
  executionToken?: string; beforeTool?: () => Promise<void>;
  modelStream?: StreamFunction;
  trustedTools?: ToolDefinition[]; shouldPause?: () => boolean;
  configSource?: () => AgentConfig;
}
function validate(options: SessionOptions) {
  const timeout = options.idleTimeoutMs ?? 15 * 60 * 1000;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2147483647) throw new Error("Idle timeout must be 1–2147483647 ms.");
}
export class SavedSession {
  private sandbox?: DockerSandbox;
  private agent?: Awaited<ReturnType<typeof createMinimalAgent>>;
  private manager?: SessionManager;
  private timer?: ReturnType<typeof setTimeout>;
  private active = false;
  private closed = false;
  private closing = false;
  private checkpointFailed = false;
  private lane: Promise<unknown> = Promise.resolve();
  private constructor(readonly store: SessionPersistence, private config: AgentConfig, private options: SessionOptions) {
    validate(options);
  }
  get id() { return this.store.state.id; }
  get containerName() { return this.sandbox?.name; }
  private notice(message: string) { this.options.onNotice?.(message); }
  private serialize() {
    if (!this.manager) throw new Error("Pi session is not loaded.");
    return redact([this.manager.getHeader(), ...this.manager.getEntries()].map((entry) => JSON.stringify(entry)).join("\n") + "\n", this.config.apiKey);
  }
  private exclusive<T>(action: () => Promise<T>): Promise<T> {
    const pending = this.lane.then(action);
    this.lane = pending.catch(() => {});
    return pending;
  }
  static async create(config: AgentConfig, workspace: string, options: SessionOptions = {}) {
    validate(options);
    const store = options.store ?? await SessionStore.create(options.root ?? ".zuse/sessions", config);
    const session = new SavedSession(store, config, options);
    try {
      await session.start(workspace);
      await session.checkpoint("initial import");
      session.armIdle();
      return session;
    } catch (error) { await session.close(); throw error; }
  }
  static async open(config: AgentConfig, id: string, options: SessionOptions = {}) {
    validate(options);
    const store = options.store ?? await SessionStore.open(options.root ?? ".zuse/sessions", id);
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
      if (store.state.recovery) session.notice(store.state.recovery);
      // Opening/listing history needs no live sandbox. Provision only for the next instruction.
      return session;
    } catch (error) { await session.close(); throw error; }
  }
  private async start(workspace?: string) {
    if (this.agent) {
      if (await this.sandbox!.healthy()) return;
      this.agent.dispose(); this.agent = undefined;
      await this.sandbox!.dispose(); this.sandbox = undefined;
      this.notice("Previous compute stopped. Restoring the last committed files and conversation without replaying commands.");
    }
    this.store.assertOwned();
    const saved = this.store.state.checkpoint ? await this.store.committed() : undefined;
    this.sandbox = await DockerSandbox.create(saved ? undefined : workspace, { sessionId: this.id, archive: saved?.archive, executionToken: this.options.executionToken });
    try {
      this.manager = SessionManager.inMemory(this.store.directory, undefined,
        saved ? parseSessionEntries(saved.history) : undefined);
      if (this.store.state.recovery) {
        this.manager.appendCustomMessageEntry("recovery", this.store.state.recovery, true);
      }
      if (saved) this.manager.appendCustomMessageEntry("resume", `Workspace and conversation restored together from checkpoint ${saved.checkpoint.createdAt}. Completed actions in this history are already reflected in these files. Follow the user's current instruction and continue unfinished work; inspect current state before retrying an interrupted action. Do not restart the original task or repeat successful edits. An interrupted transcript may contain actions after this checkpoint that were not committed. The installDependencies tool is now available for public npm packages even if older turns reported installation blocked. Dependencies and .next build caches are not restored; provision dependencies from the lockfile before running builds/tests.`, false);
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
      this.notice(saved ? "Restored saved workspace into a new container." : "Created a new session workspace.");
    } catch (error) { await this.sandbox.dispose(); this.sandbox = undefined; throw error; }
  }
  private async checkpoint(reason: string) {
    if (!this.sandbox) throw new Error("Cannot checkpoint without a sandbox.");
    try {
      await this.store.commit(this.serialize(), reason, (path) => this.sandbox!.checkpoint(path));
      this.checkpointFailed = false;
    } catch (error) { this.checkpointFailed = true; throw error; }
  }
  private armIdle() {
    clearTimeout(this.timer);
    if (this.closed || !this.sandbox) return;
    this.timer = setTimeout(() => {
      void this.sleep().catch((error: unknown) => this.notice(`Idle shutdown failed: ${error instanceof Error ? error.message : "unknown error"}`));
    }, this.options.idleTimeoutMs ?? 15 * 60 * 1000);
    this.timer.unref();
  }
  async prompt(instruction: string, onEvent: (event: AgentEvent) => void, signal?: AbortSignal, runId?: string): Promise<RunStatus> {
    if (this.closed || this.closing || this.active) throw new Error("Session is closed or already executing a run.");
    if (!instruction.trim()) throw new Error("Instruction must not be empty.");
    this.active = true;
    clearTimeout(this.timer);
    return this.exclusive(async () => {
      try {
        this.store.assertOwned();
        const current = this.options.configSource?.();
        if (current && JSON.stringify(current) !== JSON.stringify(this.config)) {
          if (this.sandbox && await this.sandbox.healthy()) await this.checkpoint("model configuration changed");
          this.agent?.dispose(); this.agent = undefined;
          await this.sandbox?.dispose(); this.sandbox = undefined;
          this.config = { ...current };
          this.notice(`Continuing this workspace with model ${current.model}.`);
        }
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
        catch (error) {
          status = "failed";
          runError = "Checkpoint failed; later edits are not committed.";
          this.store.state.recovery = runError;
          this.notice(`Checkpoint failed; the last committed version remains recoverable: ${error instanceof Error ? error.message : "unknown error"}`);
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
      } finally { this.active = false; this.armIdle(); }
    });
  }
  sleep() {
    return this.exclusive(async () => {
      if (this.closed || this.closing || this.active || !this.sandbox) return;
      clearTimeout(this.timer);
      // Do not destroy a still-live workspace after a failed save.
      await this.checkpoint("idle shutdown");
      this.agent?.dispose(); this.agent = undefined;
      await this.sandbox.dispose(); this.sandbox = undefined;
      this.notice("Idle compute stopped; files and conversation are saved.");
    });
  }
  async history() {
    const run = this.store.state.lastRun;
    const transcript = (run ? await this.store.readRunHistory(run.id) : undefined) ?? (await this.store.committed()).history;
    return SessionManager.inMemory(this.store.directory, undefined, parseSessionEntries(transcript)).buildSessionContext().messages;
  }
  close() {
    if (this.active) return Promise.reject(new Error("Stop the active run before closing the session."));
    this.closing = true;
    return this.exclusive(async () => {
      if (this.closed) return;
      clearTimeout(this.timer);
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
