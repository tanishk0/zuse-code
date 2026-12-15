// One helper per command. Keep output bounded even when nobody is polling.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { constants } from "node:os";
const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const { cmd, tty } = JSON.parse((await lines.next()).value!);
const child = spawn(tty ? "script" : "bash", tty ? ["-qefc", cmd, "/dev/null"] : ["-c", cmd],
  { env: { ...process.env, SHELL: "/bin/bash" } });
child.stdin.on("error", () => {}); // Input may race process exit.
let output = "", truncated = false;
let exit_code: number | null = null;
let wake: (() => void) | undefined;
for (const stream of [child.stdout, child.stderr]) {
  stream.setEncoding("utf8");
  stream.on("data", chunk => {
    output += chunk;
    if (output.length > 16000) { output = output.slice(-16000); truncated = true; }
  });
}
child.once("exit", (code, signal) => {
  // Drain the final pipe bytes without waiting indefinitely on detached children.
  const finish = () => {
    exit_code = code ?? 128 + constants.signals[signal!];
    wake?.();
  };
  const timer = setTimeout(finish, 50);
  child.once("close", () => { clearTimeout(timer); finish(); });
});
console.log(process.pid);
for await (const line of lines) {
  const { chars, wait } = JSON.parse(line);
  if (chars && exit_code === null) {
    if (!tty && chars === "\u0004") child.stdin.end();
    else child.stdin.write(chars);
  }
  if (exit_code === null && wait > 0) await new Promise<void>(resolve => {
    const timer = setTimeout(resolve, wait);
    wake = () => { clearTimeout(timer); resolve(); };
  });
  wake = undefined;
  console.log(JSON.stringify({ output, exit_code, truncated }));
  output = "";
  truncated = false;
}
