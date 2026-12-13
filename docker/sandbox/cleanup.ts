// Trusted control entrypoint. All tool processes run as UID 1000; keep only PID 1
// and this cleanup process. Enumerate twice to catch children reparented mid-scan.
import { readdir, readFile } from 'node:fs/promises';
const signal = process.argv[2] === "pause" ? "SIGSTOP" : process.argv[2] === "resume" ? "SIGCONT" : "SIGKILL";
for (let pass = 0; pass < 2; pass++) {
  for (const name of await readdir('/proc')) {
    const pid = Number(name);
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue;
    try {
      const status = await readFile(`/proc/${pid}/status`, 'utf8');
      if (/^Uid:\s+1000\s/m.test(status)) process.kill(pid, signal);
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) ||
          !['ENOENT', 'ESRCH'].includes(String(error.code))) throw error;
    }
  }
}
