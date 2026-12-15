// Reconstructs a clean offline Git index from trusted baseline objects and copied workspace files, ignoring sandbox Git metadata.
import { spawn } from "node:child_process";
import { reviewBytes, source, transferTimeout } from "../../docker/sandbox/limits.js";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { DockerSandbox } from "../sandbox/docker.js";
import { dockerCommand } from "../sandbox/process.js";
import type { ReviewArtifact } from "./types.js";

async function copyFiles(from: string, to: string) {
  const producer = spawn("docker", ["exec", from, "node", "/opt/zuse-tools/review.ts", "export"], { windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"] });
  const consumer = spawn("docker", ["exec", "-i", to, "node", "/opt/zuse-tools/review.ts", "import"], { windowsHide: true, shell: false, stdio: ["pipe", "ignore", "pipe"] });
  const wait = (child: typeof producer) => new Promise<void>((resolve, reject) => {
    let diagnostic = ""; child.stderr.on("data", (chunk: Buffer) => { diagnostic = (diagnostic + chunk.toString()).slice(-2000); });
    child.once("error", reject); child.once("close", (code) => code === 0 ? resolve() : reject(new Error(`Review file transfer failed: ${diagnostic}`)));
  });
  const exits = [wait(producer), wait(consumer as unknown as typeof producer)]; for (const exit of exits) void exit.catch(() => {});
  let bytes = 0;
  const bound = new Transform({ transform(chunk: Buffer, _encoding, callback) { bytes += chunk.length; callback(bytes > source.bytes * 2 ? new Error("Review file transfer exceeds 1 GiB.") : null, chunk); } });
  const timer = setTimeout(() => { producer.kill(); consumer.kill(); }, transferTimeout);
  try { await Promise.all([pipeline(producer.stdout, bound, consumer.stdin), ...exits]); }
  finally { clearTimeout(timer); producer.kill(); consumer.kill(); }
}
export async function buildReview(initialArchive: string, latestArchive: string, sourceBase?: string): Promise<Omit<ReviewArtifact, "summary" | "verification">> {
  const baseline = await DockerSandbox.create(undefined, { archive: initialArchive, ephemeral: true });
  let workspace: DockerSandbox | undefined;
  try {
    const baseSha = (await dockerCommand(["exec", baseline.name, "node", "/opt/zuse-tools/review.ts", "baseline", ...(sourceBase ? [sourceBase] : [])], { timeoutMs: transferTimeout })).trim();
    workspace = await DockerSandbox.create(undefined, { archive: latestArchive, ephemeral: true });
    await copyFiles(workspace.name, baseline.name);
    return JSON.parse(await dockerCommand(["exec", baseline.name, "node", "/opt/zuse-tools/review.ts", "finish", baseSha], { timeoutMs: transferTimeout, maxBytes: reviewBytes }));
  } finally { try { await workspace?.dispose(); } finally { await baseline.dispose(); } }
}
