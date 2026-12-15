import { randomInt } from "node:crypto";
import { Type } from "typebox";
import { startHelper } from "./helper.ts";
import type { DownloadChunk } from "../web/http.js";

const yield_time_ms = Type.Optional(Type.Integer({ minimum: 0, maximum: 60000 }));
export const shellTools = [
  { name: "exec_command", label: "Run command",
    description: "Run Bash in /workspace. Returns exit_code or a session_id after yield_time_ms (default 10000). Use a short yield for servers, without &. Set tty for terminal programs. Up to three open sessions.",
    parameters: Type.Object({ cmd: Type.String({ minLength: 1, maxLength: 32000 }), tty: Type.Optional(Type.Boolean()), yield_time_ms }, { additionalProperties: false }) },
  { name: "write_stdin", label: "Continue command",
    description: "Send input to a running session. Empty chars polls for new output. Send a newline to submit input, Ctrl+D for EOF, or Ctrl+C alone to stop. Default wait 1000 ms.",
    parameters: Type.Object({ session_id: Type.Integer({ minimum: 1 }), chars: Type.String({ maxLength: 32000 }), yield_time_ms }, { additionalProperties: false }) },
];

export type ShellArgs = { cmd: string; tty?: boolean; yield_time_ms?: number } |
  { session_id: number; chars: string; yield_time_ms?: number };
interface Chunk { output: string; exit_code: number | null; truncated: boolean; path?: string }
export interface ShellGateway {
  hosts: string[];
  get(path: string, signal: AbortSignal | undefined, send: DownloadChunk): Promise<{ status: number; type?: string; data: string }>;
}

export class ShellSessions {
  constructor(private readonly start: typeof startHelper = startHelper) {}
  private sessions = new Map<number, Awaited<ReturnType<typeof startHelper>> & { path?: string }>();
  get pids() { return [...this.sessions.values()].map(job => job.id); }
  get ids() { return [...this.sessions.keys()]; }

  close(id: number) {
    this.sessions.get(id)?.close();
    this.sessions.delete(id);
  }

  async run(container: string, args: ShellArgs, progress: (text: string) => void, gateway?: ShellGateway, signal?: AbortSignal) {
    const wait = args.yield_time_ms ?? ("cmd" in args ? 10000 : 1000);
    if (!Number.isInteger(wait) || wait < 0 || wait > 60000) throw new Error("Invalid yield_time_ms.");
    let id: number;
    let chars = "";
    if ("cmd" in args) {
      if (!args.cmd.trim() || args.cmd.length > 32000) throw new Error("Invalid command.");
      if (this.sessions.size >= 3) throw new Error("Poll or stop an open session first: " + this.ids.join(", "));
      do { id = randomInt(1, 2 ** 31); } while (this.sessions.has(id));
      this.sessions.set(id, await this.start(container, { cmd: args.cmd, tty: args.tty, gateway: gateway?.hosts }));
    } else {
      id = args.session_id;
      chars = args.chars;
    }
    const job = this.sessions.get(id);
    if (!job) throw new Error("Shell session expired or unknown. Open sessions: " + (this.ids.join(", ") || "none"));
    let output = "", truncated = false, exit_code: number | null = null;
    try {
      if (chars === "\u0003") exit_code = 130;
      else {
        const deadline = Date.now() + wait;
        do {
          // Resolve only while polling, using this run's policy even for a reused shell.
          let reply;
          if (job.path !== undefined) {
            reply = { status: 403, data: "" };
            if (gateway) {
              try {
                reply = await gateway.get(job.path, signal, async (bytes, status, type) => {
                  signal?.throwIfAborted();
                  const ok = await job.request<boolean>({ part: { status, type, data: bytes.toString("base64") } });
                  if (!ok) throw new Error("Package client disconnected.");
                });
              } catch (error) {
                signal?.throwIfAborted();
                if (error instanceof Error && /budget exhausted|byte limit|size limit/.test(error.message))
                  output += "\nProxy: " + error.message + "\n";
              }
            }
          }
          const chunk = await job.request<Chunk>({ chars, reply, wait: Math.min(500, deadline - Date.now()) });
          job.path = chunk.path;
          chars = "";
          output += chunk.output;
          truncated ||= chunk.truncated || output.length > 16000;
          output = output.slice(-16000);
          exit_code = chunk.exit_code;
          if (chunk.output && exit_code === null) progress(output);
        } while (exit_code === null && Date.now() < deadline);
      }
    } catch (error) { this.close(id); throw error; }
    if (exit_code !== null) this.close(id);
    const details = exit_code === null ? { session_id: id } : { exit_code };
    const text = JSON.stringify(details) + "\n" + (truncated ? "[earlier output truncated]\n" : "") + output;
    return { content: [{ type: "text" as const, text }], details, isError: exit_code !== null && exit_code !== 0 };
  }
}
