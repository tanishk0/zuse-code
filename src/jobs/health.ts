// Readiness includes fresh worker maintenance and the locally installed execution image.
import type { RunQueue } from "./queue.js";
import { SANDBOX_IMAGE } from "../sandbox/docker.js";
import { dockerCommand } from "../sandbox/process.js";

export function workerHealthKey(queue: RunQueue) {
  return `${queue.settings.prefix}:worker-health:${queue.settings.executionHost}`;
}
export function publishingHealthKey(prefix: string) {
  return `${prefix}:publishing-health`;
}
export async function executionReady(queue: RunQueue, requirePublishing = false) {
  const redis = await queue.queue.getBackend().client;
  if (!await redis.get(workerHealthKey(queue))) throw new Error("Agent worker is unavailable; start npm start or npm run worker.");
  if (requirePublishing && !await redis.get(publishingHealthKey(queue.settings.prefix))) throw new Error("Publishing worker is unavailable.");
  try { await dockerCommand(["image", "inspect", SANDBOX_IMAGE, "--format", "{{.Id}}"], { timeoutMs: 5000 }); }
  catch { throw new Error("Docker or the sandbox image is unavailable; start Docker and run npm run sandbox:build."); }
}
