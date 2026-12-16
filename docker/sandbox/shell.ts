// One helper per Bash process. Command text and program stdin use different
// pipes, so a foreground program can never read the next command.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readlinkSync } from "node:fs";
import { createInterface } from "node:readline";
import { constants } from "node:os";
import type { Writable } from "node:stream";
const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const { cmd, tty, proxyEnv, persistent } = JSON.parse((await lines.next()).value!);
let wake: (() => void) | undefined;
// Send the status on the same pipe as stdout/stderr, *after* their final
// bytes. Reserve fd 3 for commands and fd 4 for the original output stream.
// A NUL-delimited read preserves multiline scripts, quotes and heredocs.
const nonce = randomBytes(16).toString("hex");
const marker = "\0" + nonce;
const driver = [
  "exec 4>&1 2>&1",
  "__zuse_status() { return \"$1\"; }",
  "__zuse_code=0",
  "while IFS= builtin read -r -d '' __zuse_cmd <&3; do",
  '  __zuse_status "$__zuse_code"',
  '  builtin eval -- "$__zuse_cmd" 3<&- 4>&-',
  "  __zuse_code=$?",
  "  builtin printf '\\x00" + nonce + "%03d' \"$__zuse_code\" >&4",
  "done",
].join("\n");
// Docker's next exec may be slow to start. Stop the command group locally
// as soon as the worker closes the pipe or the foreground command exits.
// Harbor already owns the helper's process group and terminates it itself.
const ownGroup = process.argv[2] === "--process-group";
const child = spawn(tty ? "script" : "bash", tty ? ["-qefc", cmd, "/dev/null"] : ["-c", persistent ? driver : cmd],
  { stdio: ["pipe", "pipe", "pipe", "pipe"], detached: ownGroup, env: { ...process.env, ...proxyEnv, SHELL: "/bin/bash" } });
if (ownGroup && child.pid) {
  const group = child.pid;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    try { process.kill(-group, "SIGKILL"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  };
  process.stdin.once("end", stop);
  child.once("exit", stop);
  if (process.stdin.readableEnded) stop();
}
child.stdin.on("error", () => {}); // Input may race process exit.
const commands = child.stdio[3] as Writable;
commands.on("error", () => {}); // The exit handler reports a lost Bash.
let output = "", truncated = false;
let exit_code: number | null = null;
let pending = "", reusable = false, workspaceRoot = true;
function dispatch(command: string) {
  if (command.includes("\0")) throw new Error("Invalid Bash command.");
  try { workspaceRoot = readlinkSync("/proc/" + child.pid + "/cwd") === "/workspace"; }
  catch { workspaceRoot = false; }
  exit_code = null;
  reusable = false;
  commands.write(command + "\0");
}
if (persistent) dispatch(cmd);
function append(chunk: string) {
  output += chunk;
  if (output.length > 16000) { output = output.slice(-16000); truncated = true; }
}
for (const stream of [child.stdout, child.stderr]) {
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    if (exit_code !== null) return;
    if (persistent && stream === child.stdout) {
      const data = pending + chunk;
      const index = data.indexOf(marker);
      const end = index + marker.length;
      // Only hold a possible partial status frame across reads.
      const last = data.lastIndexOf("\0");
      pending = "";
      if (index >= 0 && data.length >= end + 3 && /^\d{3}$/.test(data.slice(end, end + 3))) {
        append(data.slice(0, index));
        exit_code = Number(data.slice(end, end + 3));
        reusable = !child.stdin.writableEnded;
      } else if (last >= 0 && data.length - last < marker.length + 3) {
        append(data.slice(0, last));
        pending = data.slice(last);
      } else append(data);
    } else append(chunk);
    wake?.();
  });
}
child.once("exit", (code, signal) => {
  // Drain the final pipe bytes without waiting indefinitely on detached children.
  const finish = () => {
    append(pending);
    pending = "";
    reusable = false;
    exit_code = code ?? 128 + constants.signals[signal!];
    wake?.();
  };
  const timer = setTimeout(finish, 50);
  child.once("close", () => { clearTimeout(timer); finish(); });
});
console.log(process.pid);
for await (const line of lines) {
  const { chars, wait, command } = JSON.parse(line);
  if (command !== undefined) {
    if (!reusable || child.exitCode !== null || child.signalCode !== null) throw new Error("Bash session ended.");
    dispatch(command);
  }
  if (chars && exit_code === null) {
    if (!tty && chars === "\u0004") child.stdin.end();
    else child.stdin.write(chars);
  }
  if (!output && exit_code === null && wait > 0) await new Promise<void>(resolve => {
    const timer = setTimeout(resolve, wait);
    wake = () => { clearTimeout(timer); resolve(); };
  });
  wake = undefined;
  console.log(JSON.stringify({ output, exit_code, truncated, reusable, workspaceRoot }));
  output = "";
  truncated = false;
}
