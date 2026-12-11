// Streams dependencies between containers without extracting repository/package files on the host.
import { spawn } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";

export async function copyDependencies(from: string, to: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const producer = spawn("docker", ["exec", "--user", "1000:1000", from, "tar", "-C", "/workspace", "-cf", "-", "node_modules"], { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const consumer = spawn("docker", ["exec", "-i", "--user", "1000:1000", to, "tar", "--no-same-owner", "--no-overwrite-dir", "-C", "/workspace", "-xf", "-"], { shell: false, windowsHide: true, stdio: ["pipe", "ignore", "pipe"] });
  const wait = (child: typeof producer) => new Promise<void>((accept, reject) => {
    let diagnostic = ""; child.stderr.on("data", (chunk: Buffer) => { diagnostic = (diagnostic + chunk).slice(-2000); });
    child.once("error", reject); child.once("close", (code) => code === 0 ? accept() : reject(new Error(`Dependency transfer failed: ${diagnostic}`)));
  });
  const exits = [wait(producer), wait(consumer as unknown as typeof producer)];
  for (const exit of exits) void exit.catch(() => {});
  const stop = () => { producer.kill(); consumer.kill(); };
  signal?.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(stop, 180000);
  let bytes = 0;
  const bound = new Transform({ transform(chunk: Buffer, _encoding, callback) {
    bytes += chunk.length; callback(bytes > 2 * 1024 * 1024 * 1024 ? new Error("Installed dependencies exceed 2 GiB.") : null, chunk);
  } });
  try { await Promise.all([pipeline(producer.stdout, bound, consumer.stdin), ...exits]); signal?.throwIfAborted(); }
  finally { clearTimeout(timer); signal?.removeEventListener("abort", stop); stop(); }
}
