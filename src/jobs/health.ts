// Readiness includes fresh worker maintenance and the locally installed execution image.
import type { RunQueue } from "./queue.js";
import { SANDBOX_IMAGE } from "../sandbox/docker.js";
import { dockerCommand } from "../sandbox/process.js";

export function workerHealthKey(queue: RunQueue) {
  return `${queue.settings.prefix}:worker-health:${queue.settings.executionHost}`;
}
export async function executionReady(queue: RunQueue) {
  const redis = await queue.queue.getBackend().client;
  if (!await redis.get(workerHealthKey(queue))) throw new Error("Agent worker is unavailable; start npm start or npm run worker.");
  try { await dockerCommand(["image", "inspect", SANDBOX_IMAGE, "--format", "{{.Id}}"], { timeoutMs: 5000 }); }
  catch { throw new Error("Docker or the sandbox image is unavailable; start Docker and run npm run sandbox:build."); }
}
