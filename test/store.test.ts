// Checks checkpoint atomicity, integrity validation and exclusive session access without requiring Docker.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { SessionStore } from "../src/sessions/store.js";

const config = { apiKey: "never-store-this-key", baseUrl: "http://localhost/v1", model: "test",
  contextWindow: 32768, maxTokens: 4096, timeoutMs: 10000 };

test("a failed checkpoint preserves the previous committed workspace/history pair", async () => {
  const root = await mkdtemp(join(tmpdir(), "zuse-store-"));
  const store = await SessionStore.create(root, config);
  try {
    const checkpoint = await store.commit("original history\n", "test", (path) => writeFile(path, "original archive"));
    await assert.rejects(store.commit("new history", "failure", async (path) => {
      await writeFile(path, "incomplete"); throw new Error("disk full");
    }), /disk full/);
    assert.equal(store.state.checkpoint?.id, checkpoint.id);
    assert.equal((await store.committed()).history, "original history\n");
    const raw = await readFile(join(store.directory, "state.json"), "utf8");
    assert.ok(!raw.includes(config.apiKey));
    await assert.rejects(SessionStore.open(root, store.state.id), /already being held|locked/i);
    await writeFile(store.archivePath(checkpoint.id), "corruption");
    await assert.rejects(store.committed(), /integrity/);
  } finally { await store.close(); await rm(root, { recursive: true, force: true }); }
});

test("saved session metadata can be reopened and rejects invalid path IDs", async () => {
  const root = await mkdtemp(join(tmpdir(), "zuse-store-"));
  const store = await SessionStore.create(root, config);
  const id = store.state.id;
  await store.close();
  const reopened = await SessionStore.open(root, id);
  try {
    assert.equal(reopened.state.model.model, "test");
    assert.equal((await SessionStore.list(root))[0]?.id, id);
    await assert.rejects(SessionStore.read(root, "../escape"), /UUID/);
    await assert.rejects(SessionStore.open(root, randomUUID()), /ENOENT/);
  } finally { await reopened.close(); await rm(root, { recursive: true, force: true }); }
});
