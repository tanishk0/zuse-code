// Streams bounded workspace archives between Docker and trusted storage without extracting them on the host.
import { spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import { archiveBytes as MAX_ARCHIVE_BYTES, transferTimeout } from "../../docker/sandbox/limits.js";
export async function transferArchive(container: string, file: string, direction: "save" | "restore") {
  if (direction === "restore" && (await stat(file)).size > MAX_ARCHIVE_BYTES) throw new Error("Checkpoint archive is too large.");
  const args = direction === "save"
    ? ["exec", "--user", "1000:1000", container, "tar", "--format=gnu", "--sort=name", "--mtime=@0", "--exclude=node_modules", "--exclude=./.next", "-C", "/workspace", "-cf", "-", "."]
    : ["exec", "-i", "--user", "1000:1000", container, "tar", "--exclude=node_modules", "--exclude=./.next", "--no-same-owner", "--no-overwrite-dir", "-C", "/workspace", "-xf", "-"];
  const child = spawn("docker", args, { shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  let diagnostic = "";
  child.stderr.on("data", (data: Buffer) => { diagnostic = (diagnostic + data.toString()).slice(-8000); });
  const exit = new Promise<void>((accept, reject) => {
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? accept() : reject(new Error(`Workspace ${direction} failed (${code}): ${diagnostic}`)));
  });
  // Attach immediately: a stream error can precede waiting for the exit status.
  void exit.catch(() => {});
  const timer = setTimeout(() => child.kill(), transferTimeout);
  let bytes = 0;
  const bound = new Transform({ transform(chunk: Buffer, _encoding, callback) {
    bytes += chunk.length;
    callback(bytes > MAX_ARCHIVE_BYTES ? new Error("Checkpoint archive exceeds 1152 MiB.") : null, chunk);
  } });
  try {
    if (direction === "save") {
      child.stdin.end();
      await pipeline(child.stdout, bound, createWriteStream(file, { flags: "wx", mode: 0o600 }));
    } else {
      child.stdout.resume();
      await pipeline(createReadStream(file), bound, child.stdin);
    }
    await exit;
  } catch (error) {
    child.kill();
    await exit.catch(() => {});
    throw error;
  } finally { clearTimeout(timer); }
}
