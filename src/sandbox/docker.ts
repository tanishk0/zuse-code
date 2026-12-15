// Provisions isolated Docker workspaces, routes Pi tools into them and cleans up tool processes and containers.
import { randomUUID } from "node:crypto";
import { MiB, source, workspaceMiB } from "../../docker/sandbox/limits.js";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { DependencyOptions } from "./dependency-policy.js";
import {
  createReadToolDefinition, createWriteToolDefinition, createEditToolDefinition,
  createFindToolDefinition, createGrepToolDefinition, createLsToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { dockerCommand } from "./process.js";
import { transferArchive } from "./archive.js";
import { browserTools } from "./browser.js";
import { startHelper } from "./helper.js";
import { ShellSessions, shellTools, type ShellArgs, type ShellGateway } from "./shell.js";

export const SANDBOX_IMAGE = "zuse-tools:pi-1.8.0-session6";
const tools = [createReadToolDefinition, createWriteToolDefinition, createEditToolDefinition,
  createFindToolDefinition, createGrepToolDefinition, createLsToolDefinition];
type ToolResult = Awaited<ReturnType<ToolDefinition["execute"]>>;
type ToolUpdate = Parameters<ToolDefinition["execute"]>[3];

interface ImportFile { path: string; data: string; executable: boolean }
const excluded = new Set([".git", "node_modules", ".next", ".zuse", ".ssh", ".aws", ".codex", ".agents"]);
async function importFiles(directory: string, seed: (files: ImportFile[]) => Promise<void>) {
  const root = resolve(directory);
  if (!(await lstat(root)).isDirectory()) throw new Error("Import workspace must be a real directory.");
  let files: ImportFile[] = [];
  let total = 0, entries = 0, batch = 0;
  async function walk(relative: string) {
    for (const entry of await readdir(join(root, relative), { withFileTypes: true })) {
      if (excluded.has(entry.name) || entry.name === ".env" || entry.name.startsWith(".env.")) continue;
      if (++entries > source.entries) throw new Error("Workspace exceeds 50,000 filesystem entries.");
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      const info = await lstat(join(root, path));
      if (info.isSymbolicLink()) throw new Error(`Symlinks are not imported in Phase 2: ${path}`);
      if (info.isDirectory()) await walk(path);
      else if (info.isFile()) {
        total += info.size;
        if (info.size > source.file || total > source.bytes) throw new Error("Workspace exceeds 16 MiB/file or 512 MiB total.");
        if (batch + info.size > 16 * MiB || files.length >= 2000) {
          await seed(files);
          files = [];
          batch = 0;
        }
        batch += info.size;
        files.push({ path, data: (await readFile(join(root, path))).toString("base64"), executable: Boolean(info.mode & 0o111) });
      } else throw new Error(`Unsupported workspace entry: ${path}`);
    }
  }
  await walk("");
  if (files.length) await seed(files);
}

export class DockerSandbox {
  name: string;
  private closed = false;
  private poisoned = false;
  private active = false;
  private browser?: Awaited<ReturnType<typeof startHelper>>;
  private shell = new ShellSessions();
  get shellIds() { return this.shell.ids; }
  private readers = 0;
  private parked = false;
  private manifest?: string;
  private fingerprint() {
    return dockerCommand(["exec", this.name, "node", "-e", `
      const fs = require("fs"), hash = require("crypto").createHash("sha256");
      for (const path of ["package.json","package-lock.json","npm-shrinkwrap.json",".npmrc"]) {
        if (!fs.existsSync(path)) continue;
        const stat = fs.lstatSync(path);
        if (!stat.isFile() || stat.size > ${source.file}) { console.log("invalid"); process.exit(); }
        hash.update(path + ":" + stat.size + ":").update(fs.readFileSync(path));
      }
      console.log(hash.digest("hex"));
    `]);
  }
  async trackDependencies() { this.manifest = await this.fingerprint(); }
  async cacheable() {
    return this.parked && !this.poisoned && this.manifest?.trim() !== "invalid" && this.manifest === await this.fingerprint();
  }
  async freeze() {
    await this.controlTools("pause");
    this.parked = true;
  }
  async wake(name: string) {
    this.name = name;
    if (!await this.healthy()) return false;
    await this.controlTools("resume");
    this.parked = false;
    return true;
  }
  static async restart(id: string, token: string, archive: string) {
    const sandbox = new DockerSandbox(0, true, id, token);
    if ((await dockerCommand(["inspect", "--format", "{{.Config.Image}}", sandbox.name])).trim() !== SANDBOX_IMAGE)
      throw new Error("Recreate sandbox with the current tool image.");
    if (await sandbox.healthy()) await dockerCommand(["stop", "-t", "1", sandbox.name]);
    await dockerCommand(["start", sandbox.name]);
    await transferArchive(sandbox.name, archive, "restore");
    return sandbox;
  }
  get hasServices() { return Boolean(this.browser || this.shellIds.length); }
  private constructor(readonly toolTimeoutMs: number, private readonly coding: boolean, sessionId?: string, executionToken?: string) {
    if (sessionId && !/^[0-9a-f-]{36}$/.test(sessionId)) throw new Error("Invalid sandbox session ID.");
    if (executionToken && !/^[0-9a-f-]{36}$/.test(executionToken)) throw new Error("Invalid execution token.");
    this.name = sessionId ? `zuse-session-${sessionId}${executionToken ? `-${executionToken}` : ""}` : `zuse-${randomUUID()}`;
  }

  static async create(workspace: string | undefined, options: { dependencyVolume?: string; toolTimeoutMs?: number; sessionId?: string; archive?: string; executionToken?: string; empty?: boolean; githubImporter?: boolean; dependencyInstaller?: boolean; ephemeral?: boolean } = {}) {
    if (!workspace && !options.archive && !options.empty) throw new Error("A workspace or checkpoint archive is required.");
    if (options.githubImporter && (!options.empty || workspace || options.archive || options.sessionId || options.executionToken)) throw new Error("GitHub importers must be empty disposable containers.");
    if (options.dependencyInstaller && (!options.empty || workspace || options.archive || options.sessionId || options.executionToken || options.githubImporter || options.ephemeral)) throw new Error("Dependency installers must be empty disposable containers.");
    const provisioning = options.githubImporter || options.dependencyInstaller;
    const coding = !provisioning && !options.ephemeral;
    const memory = options.dependencyInstaller ? "6g" : coding ? "4g" : "2g";
    const workspaceSize = options.dependencyInstaller ? "3g" : options.ephemeral ? "1536m" : workspaceMiB + "m";
    const timeout = options.toolTimeoutMs ?? 0;
    if (!Number.isSafeInteger(timeout) || timeout < 0 || timeout > 120000) throw new Error("Tool timeout must be 0–120000 ms (zero disables it).");
    const sandbox = new DockerSandbox(timeout, coding, options.sessionId, options.executionToken);
    try {
      await dockerCommand(["run", "-d", "--name", sandbox.name, "--label", "zuse.managed=phase2",
        ...(provisioning || options.ephemeral ? ["--rm", "--label", `zuse.role=${options.dependencyInstaller ? "dependencies" : options.githubImporter ? "github-import" : "review"}`] : []),
        ...(options.sessionId ? ["--label", `zuse.session=${options.sessionId}`] : []),
        ...(options.dependencyVolume ? ["--label", "zuse.reusable=session1"] : []),
        ...(options.executionToken ? ["--label", `zuse.execution=${options.executionToken}`] : []),
        "--pull=never", "--init", "--user", "1000:1000", "--read-only", "--cap-drop=ALL",
        "--security-opt=no-new-privileges", provisioning ? "--network=bridge" : "--network=none", `--cpus=${coding ? 2 : 1}`,
        // Network-disabled npm otherwise spends minutes retrying registry requests,
        // especially when a pipeline hides output until the install finishes.
        "--env", "NPM_CONFIG_OFFLINE=true", "--env", "NPM_CONFIG_FETCH_RETRIES=0", "--env", "NPM_CONFIG_FETCH_TIMEOUT=120000",
        `--memory=${memory}`, `--memory-swap=${memory}`, "--pids-limit=256",
        "--env", `NODE_OPTIONS=--max-old-space-size=${coding ? 2048 : options.dependencyInstaller ? 768 : 256}`,
        "--env", "NEXT_TELEMETRY_DISABLED=1", "--env", "CI=true", "--env", "npm_config_nodedir=/usr/local",
        "--ulimit", "core=0",
        // go run and go test execute temporary binaries. Keep /tmp non-executable.
        ...(coding ? ["--env", "GOTMPDIR=/workspace"] : []),
        "--tmpfs", `/workspace:rw,exec,nosuid,nodev,size=${workspaceSize},uid=1000,gid=1000,mode=0700`,
        ...(coding ? ["--mount", `type=volume,destination=/workspace/node_modules${options.dependencyVolume ? ",source=" + options.dependencyVolume : ""}`, "--mount", "type=volume,destination=/workspace/.next"] : []),
        "--tmpfs", `/tmp:rw,nosuid,nodev,size=${options.dependencyInstaller ? "1536m" : coding ? "1g" : "128m"},mode=1777`, SANDBOX_IMAGE,
        ...(provisioning || options.ephemeral ? ["sleep", "1200"] : [])]);
      if (options.archive) await transferArchive(sandbox.name, options.archive, "restore");
      else if (workspace) await importFiles(workspace, async files => { await sandbox.request({ operation: "seed", files }); });
      return sandbox;
    } catch (error) {
      try { await sandbox.dispose(); } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], `Sandbox setup and cleanup failed; inspect ${sandbox.name}.`);
      }
      throw error;
    }
  }

  static async removeSessionContainer(sessionId: string, executionToken?: string) {
    if (!/^[0-9a-f-]{36}$/.test(sessionId)) throw new Error("Invalid sandbox session ID.");
    if (executionToken && !/^[0-9a-f-]{36}$/.test(executionToken)) throw new Error("Invalid execution token.");
    const name = `zuse-session-${sessionId}${executionToken ? `-${executionToken}` : ""}`;
    let owner: string;
    try { owner = await dockerCommand(["inspect", "--format", executionToken
      ? '{{ index .Config.Labels "zuse.session" }}|{{ if eq (index .Config.Labels "zuse.reusable") "session1" }}reusable{{ else }}{{ index .Config.Labels "zuse.execution" }}{{ end }}'
      : '{{ index .Config.Labels "zuse.session" }}', name]); }
    catch (error) {
      if (error instanceof Error && /no such (object|container)/i.test(error.message)) return;
      throw error;
    }
    if (!(executionToken && owner.trim() === `${sessionId}|reusable`) && owner.trim() !== (executionToken ? `${sessionId}|${executionToken}` : sessionId)) throw new Error("Refusing to remove a container without the expected execution labels.");
    await dockerCommand(["rm", "-f", "--volumes", name]);
  }

  async checkpoint(file: string) {
    if (this.closed || this.poisoned || this.active || this.readers) throw new Error("Sandbox must be healthy and idle before checkpointing.");
    this.active = true;
    try {
      // Freeze the preview while archiving so browser state survives agent turns.
      await this.controlTools(this.hasServices ? "pause" : "kill");
      await transferArchive(this.name, file, "save");
    } finally {
      try { if (!this.parked) await this.controlTools(this.hasServices ? "resume" : "kill"); }
      catch (error) { this.poisoned = true; throw error; }
      finally { this.active = false; }
    }
  }

  async healthy() {
    if (this.closed || this.poisoned) return false;
    try { return (await dockerCommand(["inspect", "--format", "{{.State.Running}}", this.name])).trim() === "true"; }
    catch (error) {
      if (error instanceof Error && /no such (object|container)/i.test(error.message)) return false;
      throw error;
    }
  }

  private controlTools(action: "kill" | "pause" | "resume" = "kill") {
    const keep = [...this.shell.pids, ...(this.browser ? [this.browser.id] : [])];
    return dockerCommand(["exec", this.name, "node", "/opt/zuse-tools/cleanup.ts", action, ...keep.map(String)], { timeoutMs: 10000 });
  }

  private resetServices() {
    this.browser?.close();
    this.browser = undefined;
    for (const id of this.shellIds) this.shell.close(id);
  }

  private async request(payload: object, signal?: AbortSignal, onUpdate?: ToolUpdate, gateway?: ShellGateway): Promise<ToolResult> {
    if (this.closed || this.poisoned) throw new Error("Sandbox is unavailable; create a new session.");
    const name = "name" in payload ? String(payload.name) : "";
    const reading = ["read", "grep", "find", "ls"].includes(name);
    if (this.active || (!reading && this.readers)) throw new Error("A sandbox tool is already executing.");
    if (signal?.aborted) throw new Error("Sandbox tool cancelled.");
    if (reading) this.readers++; else this.active = true;
    const transport = new AbortController();
    let stopReason: string | undefined;
    let cleanup: Promise<unknown> | undefined;
    const stop = (reason: string) => {
      stopReason ??= reason;
      if (!reading) this.resetServices();
      cleanup ??= this.controlTools().catch(async (error) => {
        this.poisoned = true;
        await dockerCommand(["kill", this.name]);
        throw error;
      }).finally(() => transport.abort());
      // Awaited in finally; attach a handler immediately to prevent unhandled rejection.
      void cleanup.catch(() => {});
    };
    const abort = () => stop("Sandbox tool cancelled.");
    signal?.addEventListener("abort", abort, { once: true });
    const shell = shellTools.some(tool => tool.name === name);
    const browsing = browserTools.some(tool => tool.name === name);
    const timeout = this.toolTimeoutMs || (browsing ? 35000 : shell ? (gateway ? 195000 : 75000) : 0);
    const timer = timeout ? setTimeout(() => stop("Sandbox tool timed out."), timeout) : undefined;
    let pending = "";
    let result: ToolResult | undefined;
    let remoteError: string | undefined;
    try {
      if (shell) {
        const args = (payload as { args: ShellArgs }).args;
        if ((name === "exec_command") !== ("cmd" in args)) throw new Error("Invalid shell arguments.");
        result = await this.shell.run(this.name, args, text => onUpdate?.({ content: [{ type: "text", text }], details: {} }), gateway, signal);
        if (stopReason) throw new Error(stopReason);
        return this.checkOffline(result);
      }
      if (this.browser && name === "browser_open") {
        this.browser.close(); this.browser = undefined;
        await this.controlTools();
      }
      if (stopReason) throw new Error(stopReason);
      if (browsing) {
        if (name === "browser_open") this.browser = await startHelper(this.name);
        if (!this.browser) throw new Error("Start the preview with browser_open first.");
        const response = await this.browser.request<ToolResult & { error?: string }>(payload);
        if (stopReason) throw new Error(stopReason);
        if (response.error && name === "browser_open") { this.browser.close(); this.browser = undefined; }
        if (response.error) throw new Error(response.error);
        return response;
      }
      await dockerCommand(["exec", "-i", "--user", "1000:1000", "--workdir", "/workspace",
        this.name, "node", "/opt/zuse-tools/executor.ts"], {
        input: JSON.stringify(payload), signal: transport.signal, timeoutMs: this.toolTimeoutMs > 0 ? this.toolTimeoutMs + 15000 : 0,
        onStdout: (chunk) => {
          pending += chunk;
          let newline: number;
          while ((newline = pending.indexOf("\n")) !== -1) {
            const line = pending.slice(0, newline);
            pending = pending.slice(newline + 1);
            const event = JSON.parse(line) as { type: string; result?: ToolResult; message?: string };
            if (event.type === "update" && event.result) onUpdate?.(event.result);
            else if (event.type === "result" && event.result) result = event.result;
            else if (event.type === "error") remoteError = event.message;
            else throw new Error("Invalid sandbox protocol event.");
          }
        },
      });
      if (stopReason) throw new Error(stopReason);
      if (pending.trim() || !result) throw new Error(remoteError ?? "Sandbox returned no complete result.");
      return result;
    } catch (error) {
      throw new Error(stopReason ?? remoteError ?? (error instanceof Error ? error.message : "Sandbox execution failed."));
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      try {
        if (reading) this.readers--;
        if (cleanup) await cleanup;
        else if (!reading && (!browsing || !this.browser)) await this.controlTools();
      } catch (error) {
        this.poisoned = true;
        // Fail closed: never allow a new command after unconfirmed cleanup.
        try { await dockerCommand(["kill", this.name]); } catch { /* disposal retries removal */ }
        throw new Error(`Sandbox process cleanup failed; session disabled: ${error instanceof Error ? error.message : "unknown error"}`);
      } finally { if (!reading) this.active = false; }
    }
  }

  private checkOffline(result: ToolResult) {
    if (!result.content.some(part => part.type === "text" && /ENOTCACHED/.test(part.text))) return result;
    result.content.push({ type: "text", text: "Sandbox capability: shell networking is disabled and this dependency is not cached. Use the installDependencies tool to download public npm dependencies, then run build/test commands here. Do not repeat offline npm installs or delete lockfiles to repair registry access." });
    return { ...result, isError: true };
  }

  execute(name: string, args: unknown, signal?: AbortSignal, onUpdate?: ToolUpdate) {
    if (name === "installDependencies") return this.installDependencies(args, signal, onUpdate);
    if (!this.toolDefinitions().some((tool) => tool.name === name)) throw new Error("Unknown sandbox tool.");
    return this.request({ id: randomUUID(), name, args }, signal, onUpdate);
  }

  toolDefinitions(gateway?: ShellGateway): ToolDefinition[] {
    const interactive = this.coding ? [...browserTools, ...shellTools] : [];
    return [...tools.map((factory): ToolDefinition => {
      const definition = factory("/workspace");
      return { name: definition.name, label: definition.label, description: definition.description,
        parameters: definition.parameters, promptSnippet: definition.promptSnippet,
        promptGuidelines: definition.promptGuidelines, executionMode: "sequential",
        execute: (id, args, signal, onUpdate) => this.request({ id, name: definition.name, args }, signal, onUpdate) };
    }), { name: "installDependencies", label: "Install npm dependencies",
      description: "Install a root npm project's public registry dependencies in an isolated provisioner, then run lifecycle rebuild scripts offline. Use this before builds/tests when dependencies are absent. Source files and provider credentials never enter the downloader. Check existing dependencies before installing. Stops managed processes and previews. Private registries, Git/URL/file dependencies and workspaces are unsupported.",
      promptSnippet: "Provision npm dependencies for builds/tests without giving shell tools internet access.", executionMode: "sequential" as const,
      parameters: Type.Object({ updateLockfile: Type.Optional(Type.Boolean({ description: "Use npm install to create/update the lockfile after editing package.json; otherwise npm ci uses the existing lockfile." })),
        legacyPeerDeps: Type.Optional(Type.Boolean({ description: "Use only if this project requires npm's legacy peer dependency resolution." })) }, { additionalProperties: false }),
      execute: (_id: string, args: unknown, signal?: AbortSignal, onUpdate?: ToolUpdate) => this.installDependencies(args, signal, onUpdate),
    }, ...interactive.map((tool): ToolDefinition => ({ ...tool, executionMode: "sequential",
      description: tool.description + (gateway && tool.name === "exec_command"
        ? " Standard HTTPS_PROXY is configured for public GET and HEAD while polling. Use curl or package managers. Never include secrets or source code. Approved hosts: " + gateway.hosts.join(", ") : ""),
      execute: (id, args, signal, update) => this.request({ id, name: tool.name, args }, signal, update, gateway) }))];
  }

  private async installDependencies(args: unknown, signal?: AbortSignal, onUpdate?: ToolUpdate): Promise<ToolResult> {
    if (!args || typeof args !== "object" || Array.isArray(args) || Object.entries(args).some(([key, value]) => !["updateLockfile", "legacyPeerDeps"].includes(key) || typeof value !== "boolean")) throw new Error("Invalid dependency installer options.");
    if (this.closed || this.poisoned || this.active || this.readers) throw new Error("Sandbox must be healthy and idle before installing dependencies.");
    signal?.throwIfAborted();
    this.active = true;
    let log = "";
    const progress = (text: string) => { log = (log + text + "\n").slice(-12000); onUpdate?.({ content: [{ type: "text", text: log }], details: {} }); };
    try {
      if (this.hasServices) { this.resetServices(); await this.controlTools(); }
      this.manifest = undefined;
      const { provisionNpm } = await import("./dependencies.js");
      await provisionNpm(this.name, args as DependencyOptions, signal, progress);
    } catch (error) {
      return { content: [{ type: "text", text: `Dependency installation failed. Source files and existing lockfile are preserved unless handoff completed. ${error instanceof Error ? error.message : "Provisioning unavailable."}` }], details: {}, isError: true };
    } finally {
      // A cancelled transfer must not leave an untracked tar/exec process in the target.
      try { await this.controlTools(); }
      catch (error) { this.poisoned = true; throw error; }
      finally { this.active = false; }
    }
    progress("Running npm rebuild with networking disabled.");
    const rebuilt = await this.request({ id: randomUUID(), name: "bash", args: { command: "npm rebuild --offline --ignore-scripts=false --no-audit --no-fund", timeout: 300 } }, signal, onUpdate);
    if (!rebuilt.isError) await this.trackDependencies();
    return { ...rebuilt, content: [{ type: "text", text: "Public npm dependencies installed. Lifecycle rebuild ran in the offline coding sandbox. Check for missing dependencies after restoring." }, ...rebuilt.content] };
  }

  async dispose() {
    if (this.closed) return;
    this.resetServices();
    try { await dockerCommand(["rm", "-f", "--volumes", this.name]); }
    catch (error) {
      if (!(error instanceof Error) || !/No such container/i.test(error.message)) throw error;
    }
    this.closed = true;
  }
}
