// One foreground supervisor for local infrastructure and API/worker processes. Persistent volumes survive exit.
import { spawn, type ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { dockerCommand } from "./sandbox/process.js";
import { SANDBOX_IMAGE } from "./sandbox/docker.js";

let stopping = false;
const stopSignal = new AbortController();
const children = new Set<ChildProcess>();
function stop() {
  if (stopping) return;
  stopping = true; stopSignal.abort();
  for (const child of children) {
    // Windows process.kill is forceful. Give API/worker an IPC shutdown first so
    // active work can checkpoint and release leases before the fallback deadline.
    if (child.connected) child.send({ type: "zuse.shutdown" }, () => {});
    else child.kill("SIGTERM");
    const fallback = setTimeout(() => { if (children.has(child)) child.kill("SIGKILL"); }, 15000);
    fallback.unref();
  }
}
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
process.on("message", (message) => {
  if ((message as { type?: string })?.type === "zuse.shutdown") stop();
});

function run(file: string, args: string[] = []) {
  return new Promise<number>((accept) => {
    const child = spawn(process.execPath, ["--env-file-if-exists=.env", "--import", "tsx", file, ...args],
      { stdio: ["inherit", "inherit", "inherit", "ipc"], windowsHide: true, shell: false });
    children.add(child);
    child.once("spawn", () => process.send?.({ type: "zuse.child.started", file, pid: child.pid }));
    child.once("error", () => { console.error(`Could not launch ${file}.`); });
    child.once("close", (code) => { children.delete(child); accept(code ?? 1); });
  });
}
async function pause(ms: number) { await delay(ms, undefined, { signal: stopSignal.signal }).catch(() => {}); }
async function supervise(file: string) {
  while (!stopping) {
    await run(file);
    if (!stopping) { console.log(`${file} stopped; retrying in 3 seconds.`); await pause(3000); }
  }
}
async function main() {
  while (!stopping) {
    try {
      await dockerCommand(["compose", "-p", "zuse-code", "up", "-d", "--wait"], { timeoutMs: 120000, signal: stopSignal.signal });
      try { await dockerCommand(["image", "inspect", SANDBOX_IMAGE]); }
      catch { await dockerCommand(["build", "-t", SANDBOX_IMAGE, "docker/sandbox"], { timeoutMs: 600000, signal: stopSignal.signal }); }
      if (stopping) return;
      if (await run("src/db/commands.ts", ["migrate"]) !== 0) throw new Error("Migrations unavailable.");
      if (stopping) return;
      if (await run("src/db/commands.ts", ["storage"]) !== 0) throw new Error("Object storage unavailable.");
      break;
    } catch {
      if (!stopping) { console.log("Waiting for local infrastructure. Check Docker Desktop and .env; retrying in 5 seconds."); await pause(5000); }
    }
  }
  if (stopping) return;
  console.log("Local infrastructure ready. Supervising API and worker; Ctrl+C stops the app and preserves saved sessions.");
  await Promise.all([supervise("src/api/server.ts"), supervise("src/jobs/main.ts")]);
}
main().catch(() => { stop(); process.exitCode = 1; }).finally(() => {
  if (process.connected) process.disconnect();
});
