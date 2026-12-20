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
import { localGateway, startEgress } from "./egress.js";
import { dependencyState, provisionNpm } from "./dependencies.js";
import { dockerCommand } from "./process.js";
import { transferArchive } from "./archive.js";
import { browserTools, missingPreviewBinary, previewScript } from "./browser.js";
import { startHelper } from "./helper.js";
import { ShellSessions, shellTools, type ShellArgs, type ShellGateway } from "./shell.js";

export const SANDBOX_IMAGE = "zuse-tools:pi-1.8.0-session9";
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
      // Allow only the Markdown rule directory from the otherwise private .zuse tree.
      if (relative === ".zuse" && (entry.name !== "rules" || !entry.isDirectory())) continue;
      if (relative === ".zuse/rules" && (!entry.isFile() || !/^[\w.-]+\.md$/.test(entry.name))) continue;
      if ((excluded.has(entry.name) && !(entry.name === ".zuse" && !relative && entry.isDirectory())) ||
          entry.name === ".env" || entry.name.startsWith(".env.")) continue;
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
  private disposing?: Promise<void>;
  private poisoned = false;
  get unavailable() { return this.closed || this.poisoned; }
  private active = false;
  private previewOrigin?: string;
  private browser?: Awaited<ReturnType<typeof startHelper>>;
  private shell = new ShellSessions();
  private proxy?: Awaited<ReturnType<typeof startEgress>>;
  private local?: ShellGateway;

  bindGateway(gateway?: ShellGateway) {
    if (this.proxy && (!gateway || !this.proxy.bind(gateway))) {
      this.proxy.close();
      this.proxy = undefined;
    }
  }
  private async shellEnvironment(gateway?: ShellGateway) {
    this.bindGateway(gateway);
    if (!gateway?.hosts.length) return;
    this.proxy ??= await startEgress(this.name, gateway);
    return this.proxy.env;
  }
  get shellIds() { return this.shell.ids; }
  get shellReady() { return this.shell.ready; }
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
    this.proxy?.suspend();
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
  // Even an idle Bash may have children writing to the workspace.
  get hasServices() { return Boolean(this.browser || this.shellReady || this.shellIds.length); }

  async stopBackgroundJobs() {
    if (!this.shellReady) return;
    // Preserve Bash state for warm reuse, but sweep its background descendants.
    try { await this.controlTools("kill", true); }
    catch (error) { await this.disable(); throw error; }
  }
  private constructor(readonly toolTimeoutMs: number, private readonly coding: boolean, sessionId?: string, executionToken?: string) {
    if (sessionId && !/^[0-9a-f-]{36}$/.test(sessionId)) throw new Error("Invalid sandbox session ID.");
    if (executionToken && !/^[0-9a-f-]{36}$/.test(executionToken)) throw new Error("Invalid execution token.");
    this.name = sessionId ? `zuse-session-${sessionId}${executionToken ? `-${executionToken}` : ""}` : `zuse-${randomUUID()}`;
  }

  static async create(workspace: string | undefined, options: { dependencyVolume?: string; toolTimeoutMs?: number; sessionId?: string; archive?: string; executionToken?: string; empty?: boolean; githubImporter?: boolean; ephemeral?: boolean } = {}) {
    if (!workspace && !options.archive && !options.empty) throw new Error("A workspace or checkpoint archive is required.");
    if (options.githubImporter && (!options.empty || workspace || options.archive || options.sessionId || options.executionToken)) throw new Error("GitHub importers must be empty disposable containers.");
    const provisioning = options.githubImporter;
    const coding = !provisioning && !options.ephemeral;
    const memory = coding ? "4g" : "2g";
    const workspaceSize = options.ephemeral ? "1536m" : workspaceMiB + "m";
    const timeout = options.toolTimeoutMs ?? 0;
    if (!Number.isSafeInteger(timeout) || timeout < 0 || timeout > 120000) throw new Error("Tool timeout must be 0–120000 ms (zero disables it).");
    const sandbox = new DockerSandbox(timeout, coding, options.sessionId, options.executionToken);
    try {
      await dockerCommand(["run", "-d", "--name", sandbox.name, "--label", "zuse.managed=phase2",
        ...(provisioning || options.ephemeral ? ["--rm", "--label", `zuse.role=${options.githubImporter ? "github-import" : "review"}`] : []),
        ...(options.sessionId ? ["--label", `zuse.session=${options.sessionId}`] : []),
        ...(options.dependencyVolume ? ["--label", "zuse.reusable=session1"] : []),
        ...(options.executionToken ? ["--label", `zuse.execution=${options.executionToken}`] : []),
        "--pull=never", "--init", "--user", "1000:1000", "--read-only", "--cap-drop=ALL",
        "--security-opt=no-new-privileges", provisioning ? "--network=bridge" : "--network=none", `--cpus=${coding ? 2 : 1}`,
        // Network-disabled npm otherwise spends minutes retrying registry requests,
        // especially when a pipeline hides output until the install finishes.
        "--env", "NPM_CONFIG_OFFLINE=true", "--env", "NPM_CONFIG_FETCH_RETRIES=0", "--env", "NPM_CONFIG_FETCH_TIMEOUT=120000",
        `--memory=${memory}`, `--memory-swap=${memory}`, "--pids-limit=256",
        "--env", `NODE_OPTIONS=--max-old-space-size=${coding ? 2048 : 256}`,
        "--env", "NEXT_TELEMETRY_DISABLED=1", "--env", "CI=true", "--env", "npm_config_nodedir=/usr/local",
        "--ulimit", "core=0",
        // go run and go test execute temporary binaries. Keep /tmp non-executable.
        ...(coding ? ["--env", "GOTMPDIR=/workspace"] : []),
        "--tmpfs", `/workspace:rw,exec,nosuid,nodev,size=${workspaceSize},uid=1000,gid=1000,mode=0700`,
        ...(coding ? ["--mount", `type=volume,destination=/workspace/node_modules${options.dependencyVolume ? ",source=" + options.dependencyVolume : ""}`, "--mount", "type=volume,destination=/workspace/.next"] : []),
        "--tmpfs", `/tmp:rw,nosuid,nodev,size=${coding ? "1g" : "128m"},mode=1777`, SANDBOX_IMAGE,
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

  private controlTools(action: "kill" | "pause" | "resume" = "kill", endRun = false) {
    const keep = [...this.shell.pids(endRun), ...(this.proxy ? [this.proxy.id] : []), ...(this.browser ? [this.browser.id] : [])];
    // Use the full Docker lifecycle deadline. A timed-out docker exec can
    // still run inside the container, so never race it with another sweep.
    return dockerCommand(["exec", this.name, "node", "/opt/zuse-tools/cleanup.ts", action, ...keep.map(String)]);
  }

  private closeBrowser() {
    this.browser?.close();
    this.browser = undefined;
    this.previewOrigin = undefined;
  }

  private async disable() {
    if (this.poisoned) return;
    this.poisoned = true;
    // An unconfirmed sweep may still be running. Disposal will retry removal.
    await dockerCommand(["kill", this.name]).catch(() => {});
  }

  private resetServices() {
    this.proxy?.close();
    this.proxy = undefined;
    this.closeBrowser();
    this.shell.reset();
  }

  private async request(payload: object, signal?: AbortSignal, onUpdate?: ToolUpdate, gateway?: ShellGateway): Promise<ToolResult> {
    if (this.unavailable) throw new Error("Sandbox unavailable. Continue in this session from the last saved checkpoint.");
    const name = "name" in payload ? String(payload.name) : "";
    const reading = ["read", "grep", "find", "ls"].includes(name);
    const shell = shellTools.some(tool => tool.name === name);
    const browsing = browserTools.some(tool => tool.name === name);
    if (this.active || (!reading && this.readers)) throw new Error("A sandbox tool is already executing.");
    if (signal?.aborted) throw new Error("Sandbox tool cancelled.");
    if (reading) this.readers++; else this.active = true;
    const transport = new AbortController();
    let stopReason: string | undefined;
    let cleanup: Promise<unknown> | undefined;
    const stop = (reason: string) => {
      if (stopReason) return;
      stopReason = reason;
      if (browsing) this.closeBrowser();
      // Remove only the interrupted terminal before collecting the PIDs to
      // keep. File tools have no managed shell or preview to tear down.
      if (shell) transport.abort();
      cleanup ??= this.controlTools().catch(async (error) => {
        await this.disable();
        throw error;
      }).finally(() => transport.abort());
      // Awaited in finally; attach a handler immediately to prevent unhandled rejection.
      void cleanup.catch(() => {});
    };
    const abort = () => stop("Sandbox tool cancelled.");
    signal?.addEventListener("abort", abort, { once: true });
    const timeout = this.toolTimeoutMs || (name === "browser_open" ? 90000 : browsing ? 35000 : shell ? 75000 : 0);
    const timer = timeout ? setTimeout(() => stop("Sandbox tool timed out."), timeout) : undefined;
    let pending = "";
    let result: ToolResult | undefined;
    let remoteError: string | undefined;
    try {
      if (shell) {
        const args = (payload as { args: ShellArgs }).args;
        if ((name === "exec_command") !== ("cmd" in args)) throw new Error("Invalid shell arguments.");
        const env = await this.shellEnvironment(gateway);
        if (stopReason) throw new Error(stopReason);
        const command = await this.shell.run(this.name, args, text => onUpdate?.({ content: [{ type: "text", text }], details: {} }), env, transport.signal);
        if (stopReason) throw new Error(stopReason);
        if (command.installed) {
          await dependencyState(this.name, "mark", {}, signal);
          await this.trackDependencies();
        }
        return this.checkOffline(command);
      }
      // A preview command runs under the browser helper. Navigating to another
      // route must not kill that server and fall back to a static file server.
      const preview = name === "browser_open" ? (payload as { args: { url: string; command?: string } }).args : undefined;
      const origin = preview && URL.canParse(preview.url) ? new URL(preview.url).origin : undefined;
      if (this.browser && preview && (preview.command || origin !== this.previewOrigin)) {
        this.closeBrowser();
        cleanup = this.controlTools();
        await cleanup;
        cleanup = undefined;
      }
      if (stopReason) throw new Error(stopReason);
      if (browsing) {
        if (preview && !this.browser) {
          this.browser = await startHelper(this.name);
          this.previewOrigin = origin;
          if (stopReason) throw new Error(stopReason);
        }
        if (!this.browser) throw new Error("Start the preview with browser_open first.");
        const response = await this.browser.request<ToolResult & { error?: string }>(payload);
        if (stopReason) throw new Error(stopReason);
        if (response.error) {
          remoteError = response.error;
          throw new Error(response.error);
        }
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
      if (browsing && (name === "browser_open" || !remoteError)) this.closeBrowser();
      remoteError = stopReason ?? remoteError ?? (error instanceof Error ? error.message : "Sandbox execution failed.");
      throw new Error(remoteError);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      try {
        if (reading) this.readers--;
        if (cleanup) await cleanup;
        else if (!reading && (!browsing || !this.browser)) await this.controlTools();
      } catch (error) {
        await this.disable();
        const detail = error instanceof Error ? error.message : "unknown error";
        const original = remoteError && remoteError !== detail ? " Original tool error: " + remoteError : "";
        throw new Error(`Sandbox process cleanup failed after ${name || "setup"}: ${detail}${original}`, { cause: error });
      } finally { if (!reading) this.active = false; }
    }
  }

  private checkOffline(result: ToolResult) {
    if (!result.content.some(part => part.type === "text" && /ENOTCACHED/.test(part.text))) return result;
    result.content.push({ type: "text", text: "Sandbox capability: npm could not find this dependency in its offline cache. If the public npm registry is allowed, use the installDependencies tool for declared dependencies. Otherwise report the blocked download. Do not repeat offline installs or delete lockfiles." });
    return { ...result, isError: true };
  }

  execute(name: string, args: unknown, signal?: AbortSignal, onUpdate?: ToolUpdate) {
    if (name === "installDependencies") return this.installDependencies(args, signal, onUpdate);
    if (!this.toolDefinitions().some((tool) => tool.name === name)) throw new Error("Unknown sandbox tool.");
    if (name === "browser_open") return this.openPreview(args, signal, onUpdate);
    return this.request({ id: randomUUID(), name, args }, signal, onUpdate);
  }

  private async openPreview(args: unknown, signal?: AbortSignal, onUpdate?: ToolUpdate, gateway?: ShellGateway) {
    if (this.unavailable) throw new Error("Sandbox unavailable. Continue in this session from the last saved checkpoint.");
    const script = previewScript(args);
    if (script) {
      const missing = await missingPreviewBinary(this.name, script, signal);
      if (missing) {
        if (this.shellIds.length) throw new Error(`Missing ${missing}. Finish active shell sessions before using installDependencies, then retry the preview.`);
        onUpdate?.({ content: [{ type: "text", text: `Installing missing preview dependency: ${missing}` }], details: {} });
        // Installation has its own deadline. Start the browser timeout only once it succeeds.
        const install = await this.installDependencies({}, signal, onUpdate, gateway);
        if (install.isError) return install;
        if (await missingPreviewBinary(this.name, script, signal))
          throw new Error(`The npm install did not provide ${missing}. Check the dependency version and npm bin-links setting.`);
      }
    }
    return this.request({ id: randomUUID(), name: "browser_open", args }, signal, onUpdate);
  }

  toolDefinitions(gateway?: ShellGateway): ToolDefinition[] {
    const interactive = this.coding ? [...browserTools, ...shellTools] : [];
    return [...tools.map((factory): ToolDefinition => {
      const definition = factory("/workspace");
      return { name: definition.name, label: definition.label, description: definition.description,
        parameters: definition.parameters, prepareArguments: definition.prepareArguments,
        promptSnippet: definition.promptSnippet,
        promptGuidelines: definition.promptGuidelines, executionMode: "sequential",
        execute: (id, args, signal, onUpdate) => this.request({ id, name: definition.name, args }, signal, onUpdate) };
    }), { name: "installDependencies", label: "Install npm dependencies",
      description: "Install public npm dependencies directly in this workspace via a restricted registry proxy. Reuses matching installs. Changed installs stop active shells and previews and run lifecycle rebuilds offline. Private registries, Git/URL/file dependencies and workspaces are unsupported.",
      promptSnippet: "Check or install dependencies directly in the persistent workspace.", executionMode: "sequential" as const,
      parameters: Type.Object({ force: Type.Optional(Type.Boolean({ description: "Reinstall a damaged dependency tree even if inputs match." })), updateLockfile: Type.Optional(Type.Boolean({ description: "Use npm install to create/update the lockfile after editing package.json; otherwise npm ci uses the existing lockfile." })),
        legacyPeerDeps: Type.Optional(Type.Boolean({ description: "Use only if this project requires npm's legacy peer dependency resolution." })) }, { additionalProperties: false }),
      execute: (_id: string, args: unknown, signal?: AbortSignal, onUpdate?: ToolUpdate) => this.installDependencies(args, signal, onUpdate, gateway),
    }, ...interactive.map((tool): ToolDefinition => ({ ...tool, executionMode: "sequential",
      description: tool.description + (gateway?.hosts.length && tool.name === "exec_command"
        ? " Standard HTTPS_PROXY is configured for public GET and HEAD during this run. Use curl or package managers. Never include secrets or source code. Approved hosts: " + gateway.hosts.join(", ") : ""),
      execute: (id, args, signal, update) => tool.name === "browser_open" ? this.openPreview(args, signal, update, gateway)
        : this.request({ id, name: tool.name, args }, signal, update, gateway) }))];
  }

  private async installDependencies(args: unknown, signal?: AbortSignal, onUpdate?: ToolUpdate, gateway?: ShellGateway): Promise<ToolResult> {
    if (!args || typeof args !== "object" || Array.isArray(args) || Object.entries(args).some(([key, value]) => !["updateLockfile", "legacyPeerDeps", "force"].includes(key) || typeof value !== "boolean")) throw new Error("Invalid dependency installer options.");
    if (this.closed || this.poisoned || this.active || this.readers) throw new Error("Sandbox must be healthy and idle before installing dependencies.");
    signal?.throwIfAborted();
    this.active = true;
    let log = "";
    const progress = (text: string) => { log = (log + text + "\n").slice(-12000); onUpdate?.({ content: [{ type: "text", text: log }], details: {} }); };
    const options = args as DependencyOptions;
    try {
      if (!options.force && await dependencyState(this.name, "check", options, signal) === "ready") {
        await this.trackDependencies();
        return { content: [{ type: "text", text: "Reused installed npm dependencies. No downloads or rebuild needed." }], details: { reused: true } };
      }
      const policy = gateway ?? (this.local ??= localGateway());
      if (!policy.hosts.includes("registry.npmjs.org"))
        throw new Error("Public npm downloads are disabled by the workspace network policy.");
      this.resetServices();
      await this.controlTools();
      this.manifest = undefined;
      await provisionNpm(this.name, options, policy, signal, progress);
    } catch (error) {
      return { content: [{ type: "text", text: `Dependency installation failed in the workspace. Check the manifest and lockfile before retrying. ${error instanceof Error ? error.message : "Provisioning unavailable."}` }], details: {}, isError: true };
    } finally {
      // A cancelled Docker client can leave npm running inside the container.
      try { await this.controlTools(); }
      catch (error) { this.poisoned = true; throw error; }
      finally { this.active = false; }
    }
    progress("Running npm rebuild with networking disabled.");
    let rebuilt: ToolResult;
    try {
      rebuilt = await this.request({ id: randomUUID(), name: "bash", args: { command: "npm rebuild --offline --ignore-scripts=false --no-audit --no-fund", timeout: 300 } }, signal, onUpdate);
    } catch (error) {
      throw new Error("Offline npm rebuild failed. " + (error instanceof Error ? error.message : "Sandbox command interrupted."), { cause: error });
    }
    if (rebuilt.isError) return rebuilt;
    await dependencyState(this.name, "mark", options, signal);
    await this.trackDependencies();
    return { ...rebuilt, content: [{ type: "text", text: "Public npm dependencies installed directly in the workspace. Offline rebuild completed." }, ...rebuilt.content] };
  }

  dispose() {
    // Abort and normal teardown can overlap. Share the removal, but allow a retry if it failed.
    return this.disposing ??= this.remove().catch(error => {
      this.disposing = undefined;
      throw error;
    });
  }

  private async remove() {
    this.resetServices();
    try { await dockerCommand(["rm", "-f", "--volumes", this.name]); }
    catch (error) {
      if (!(error instanceof Error) || !/No such container/i.test(error.message)) throw error;
    }
    this.closed = true;
  }
}
