// Keep only explicitly managed process trees while cleaning up short-lived commands.
import { readdirSync, readFileSync } from "node:fs";
const action = process.argv[2];
const signal = action === "pause" ? "SIGSTOP" : action === "resume" ? "SIGCONT" : "SIGKILL";
const main = Number(readFileSync("/proc/1/task/1/children", "utf8").split(" ")[0]);
const keep = new Set(process.argv.slice(3).map(Number));
for (let pass = 0; pass < 2; pass++) {
  const parents = new Map<number, number>();
  for (const name of readdirSync("/proc")) {
    const pid = Number(name);
    if (!(pid > 1) || pid === main || pid === process.pid) continue;
    try {
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      parents.set(pid, Number(status.match(/^PPid:\s+(\d+)/m)?.[1]));
    } catch (error: any) { if (!["ENOENT", "ESRCH"].includes(error.code)) throw error; }
  }
  for (const pid of parents.keys()) {
    let root = pid;
    while (parents.has(root) && !keep.has(root)) root = parents.get(root)!;
    if (signal === "SIGKILL" && keep.has(root)) continue;
    try { process.kill(pid, signal); }
    catch (error: any) { if (error.code !== "ESRCH") throw error; }
  }
}
