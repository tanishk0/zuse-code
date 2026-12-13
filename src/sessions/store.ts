// Shared checkpoint metadata and persistence contract.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import type { AgentConfig } from "../config.js";
import type { RunStatus } from "../events.js";

export interface Checkpoint {
  id: string; createdAt: string; reason: string; workspaceHash: string; historyHash: string;
}
export interface SavedState {
  version: 1; id: string; createdAt: string; updatedAt: string;
  model: Omit<AgentConfig, "apiKey">; checkpoint?: Checkpoint;
  lastRun?: { id: string; status: RunStatus | "queued" | "running" | "continued"; instruction?: string; startedAt: string; endedAt?: string; error?: string };
  recovery?: string;
}

export interface SessionPersistence {
  readonly directory: string; state: SavedState;
  assertOwned(): void;
  save(): Promise<void>;
  committed(): Promise<{ archive: string; history: string; checkpoint: Checkpoint }>;
  commit(history: string, reason: string, saveWorkspace: (path: string) => Promise<void>): Promise<Checkpoint>;
  writeRunHistory(history: string): Promise<void>;
  close(): Promise<void>;
}

export async function fileHash(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}
