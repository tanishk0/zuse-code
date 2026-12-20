import { randomInt } from "node:crypto";
import { Type } from "typebox";
import { startHelper } from "./helper.ts";
import type { DownloadChunk } from "../web/http.js";

const yield_time_ms = Type.Optional(Type.Integer({ minimum: 0, maximum: 60000 }));
export const shellTools = [
  { name: "exec_command", label: "Run command",
    description: "Run in the workspace's persistent Bash. Prior cd, variables, exports, functions and options carry over. Use pwd to check location. A busy shell uses another terminal. isolated:true starts a one-off shell at the workspace root, as does tty:true for terminal programs. Returns exit_code or a running session_id after yield_time_ms (default 10000). Servers can run in persistent Bash with logs redirected and & (save $! to stop them). Background jobs stop at task end. For a controllable session_id use isolated:true with a short yield and no &. Up to three foreground sessions.",
    parameters: Type.Object({ cmd: Type.String({ minLength: 1, maxLength: 32000 }), tty: Type.Optional(Type.Boolean()), isolated: Type.Optional(Type.Boolean()), yield_time_ms }, { additionalProperties: false }) },
  { name: "write_stdin", label: "Continue command",
    description: "Send input to a running session. Empty chars polls for new output. Send a newline to submit input, Ctrl+D for EOF, or Ctrl+C alone to stop. Default wait 1000 ms.",
    parameters: Type.Object({ session_id: Type.Integer({ minimum: 1 }), chars: Type.String({ maxLength: 32000 }), yield_time_ms }, { additionalProperties: false }) },
];

export type ShellArgs = { cmd: string; tty?: boolean; isolated?: boolean; yield_time_ms?: number } |
  { session_id: number; chars: string; yield_time_ms?: number };
interface Chunk { output: string; exit_code: number | null; truncated: boolean; reusable: boolean; workspaceRoot: boolean }
type Terminal = Awaited<ReturnType<typeof startHelper>> & {
  idle: boolean;
  proxyEnv?: Record<string, string>;
  npmInstall: boolean;
};
export interface ShellGateway {
  hosts: string[];
  get(path: string, signal: AbortSignal | undefined, send: DownloadChunk): Promise<{ status: number; type?: string; data: string }>;
}

export class ShellSessions {
  private readonly start: typeof startHelper;
  constructor(start: typeof startHelper = startHelper) { this.start = start; }
  // Stable insertion order gives the original shell priority once a yielded
  // command finishes. Public IDs belong to running commands, never idle Bash.
  private terminals = new Set<Terminal>();
  private sessions = new Map<number, Terminal>();
  pids(endRun = false) { return [...this.terminals].map(job => endRun && job.idle ? "idle:" + job.id : String(job.id)); }
  get ids() { return [...this.sessions.keys()]; }
  get ready() { return [...this.terminals].some(job => job.idle); }

  reset() {
    for (const job of this.terminals) job.close();
    this.terminals.clear();
    this.sessions.clear();
  }

  close(id: number) {
    const job = this.sessions.get(id);
    if (!job) return;
    job.close();
    this.terminals.delete(job);
    this.sessions.delete(id);
  }

  async run(container: string, args: ShellArgs, progress: (text: string) => void, proxyEnv?: Record<string, string>, signal?: AbortSignal) {
    const wait = args.yield_time_ms ?? ("cmd" in args ? 10000 : 1000);
    if (!Number.isInteger(wait) || wait < 0 || wait > 60000) throw new Error("Invalid yield_time_ms.");
    let id: number;
    let chars = "";
    let command: string | undefined;
    if ("cmd" in args) {
      if (!args.cmd.trim() || args.cmd.length > 32000 || args.cmd.includes("\0")) throw new Error("Invalid command.");
      if (this.sessions.size >= 3) throw new Error("Poll or stop an open session first: " + this.ids.join(", "));
      do { id = randomInt(1, 2 ** 31); } while (this.sessions.has(id));
      const persistent = !args.tty && !args.isolated;
      // A replacement gateway has a different proxy address and certificate.
      for (const terminal of this.terminals) {
        if (terminal.idle && terminal.proxyEnv !== proxyEnv) {
          terminal.close();
          this.terminals.delete(terminal);
        }
      }
      let terminal = persistent ? [...this.terminals].find(t => t.idle) : undefined;
      if (terminal) {
        terminal.idle = false;
        command = args.cmd;
      } else {
        const helper = await this.start(container, { cmd: args.cmd, tty: args.tty, persistent, proxyEnv });
        terminal = { ...helper, proxyEnv, idle: false, npmInstall: false };
        this.terminals.add(terminal);
      }
      // Only a plain foreground npm command can attest to its own exit status.
      const npmInstall = /^npm[ \t]+(?:i|install|ci|add|uninstall|remove)(?:[ \t]+[a-zA-Z0-9@/._^~=-]+)*$/.test(args.cmd.trim()) &&
        !/(?:^|\s)(?:-g|--global|--prefix|--ignore-scripts|--dry-run|--package-lock-only|--no-save)(?:\s|=|$)/.test(args.cmd);
      terminal.npmInstall = npmInstall;
      this.sessions.set(id, terminal);
    } else {
      id = args.session_id;
      chars = args.chars;
    }
    const job = this.sessions.get(id);
    if (!job) throw new Error("Shell session expired or unknown. Open sessions: " + (this.ids.join(", ") || "none"));
    let output = "", truncated = false, exit_code: number | null = null;
    let reusable = false, workspaceRoot = false;
    const cancel = () => this.close(id);
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      signal?.throwIfAborted(); // Helper startup may have raced cancellation.
      if (chars === "\u0003") exit_code = 130;
      else {
        const deadline = Date.now() + wait;
        do {
          signal?.throwIfAborted();
          const chunk = await job.request<Chunk>({ command, chars, wait: Math.min(500, deadline - Date.now()) });
          signal?.throwIfAborted();
          command = undefined;
          chars = "";
          reusable = chunk.reusable;
          workspaceRoot = chunk.workspaceRoot;
          output += chunk.output;
          truncated ||= chunk.truncated || output.length > 16000;
          output = output.slice(-16000);
          exit_code = chunk.exit_code;
          if (chunk.output && exit_code === null) progress(output);
        } while (exit_code === null && Date.now() < deadline);
      }
    } catch (error) { this.close(id); throw error; }
    finally { signal?.removeEventListener("abort", cancel); }
    if (exit_code !== null) {
      if (reusable) {
        job.idle = true;
        this.sessions.delete(id);
      } else this.close(id);
    }
    const details = exit_code === null ? { session_id: id } : { exit_code };
    const text = JSON.stringify(details) + "\n" + (truncated ? "[earlier output truncated]\n" : "") + output;
    return { content: [{ type: "text" as const, text }], details, isError: exit_code !== null && exit_code !== 0,
      ...(job.npmInstall && workspaceRoot && exit_code === 0 ? { installed: true } : {}) };
  }
}
