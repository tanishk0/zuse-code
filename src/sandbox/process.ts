// Runs Docker CLI commands without a host shell, with bounded output, deadlines and cancellation.
import { spawn } from "node:child_process";

export interface DockerCommandOptions {
  input?: string | Buffer;
  signal?: AbortSignal;
  /** Zero disables the timer for active tool execution; lifecycle calls remain bounded by default. */
  timeoutMs?: number;
  maxBytes?: number;
  onStdout?: (chunk: string) => void;
}

// Argument arrays only; never interpolate model commands into a host shell.
export function dockerCommand(args: string[], options: DockerCommandOptions = {}): Promise<string> {
  return new Promise((accept, reject) => {
    if (options.signal?.aborted) { reject(new Error("Docker operation cancelled.")); return; }
    const child = spawn("docker", args, { shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let bytes = 0;
    let failure: Error | undefined;
    const fail = (error: Error) => { failure ??= error; child.kill(); };
    const abort = () => fail(new Error("Docker operation cancelled."));
    const timer = options.timeoutMs === 0 ? undefined : setTimeout(() => fail(new Error("Docker operation timed out.")), options.timeoutMs ?? 30000);
    options.signal?.addEventListener("abort", abort, { once: true });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > (options.maxBytes ?? 2 * 1024 * 1024)) {
        fail(new Error("Sandbox output exceeded the transport limit.")); return;
      }
      stdout += chunk;
      try { options.onStdout?.(chunk); } catch (error) { fail(error instanceof Error ? error : new Error("Invalid executor response.")); }
    });
    child.stderr.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-8000); });
    // EPIPE is expected if a command is cancelled before consuming all input.
    child.stdin.on("error", (error) => { if ((error as NodeJS.ErrnoException).code !== "EPIPE") fail(error); });
    child.on("error", (error) => { failure ??= error; });
    child.on("close", (code) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      if (failure) reject(failure);
      else if (code !== 0) reject(new Error(`Docker command failed (${code}): ${stderr || stdout.slice(-4000)}`));
      else accept(stdout);
    });
    child.stdin.end(options.input ?? "");
  });
}
