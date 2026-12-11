// Exercises live rotation using real .env files without modifying developer credentials.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ModelConfigSource } from "../src/model-config.js";

test("model/key/endpoint rotate together and invalid edits do not silently reuse old credentials", async () => {
  const root = await mkdtemp(join(tmpdir(), "zuse-model-config-")), file = join(root, ".env");
  const original = { ZUSE_MODEL: "first", ZUSE_API_KEY: "first-key", ZUSE_BASE_URL: "https://first.invalid/v1" };
  try {
    await writeFile(file, Object.entries(original).map(([k, v]) => `${k}=${v}`).join("\n"));
    const source = new ModelConfigSource(file, original);
    const activeRun = source.config();
    await writeFile(file, "ZUSE_MODEL=second\nZUSE_API_KEY=second-key\nZUSE_BASE_URL=https://second.invalid/v1\nZUSE_CONTEXT_WINDOW=16000\nZUSE_MAX_OUTPUT_TOKENS=2000\n");
    assert.equal(source.config().model, "second");
    assert.equal(source.config().apiKey, "second-key");
    assert.equal(source.config().baseUrl, "https://second.invalid/v1");
    assert.equal(source.config().contextWindow, 16000);
    assert.equal(activeRun.apiKey, "first-key", "rotation must not alter an active run's snapshot");
    await writeFile(file, "ZUSE_MODEL=second\nZUSE_API_KEY=\n");
    assert.throws(() => source.config(), /ZUSE_API_KEY/);
    assert.equal(source.settings().model, "second", "history/API model discovery needs no live provider key");
    await rm(file);
    assert.throws(() => source.config(), /missing/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("explicit process overrides and environment-only deployments retain precedence", async () => {
  const root = await mkdtemp(join(tmpdir(), "zuse-model-override-")), file = join(root, ".env");
  try {
    await writeFile(file, "ZUSE_MODEL=file-model\nZUSE_API_KEY=file-key\n");
    const source = new ModelConfigSource(file, { ZUSE_MODEL: "deployment-model", ZUSE_API_KEY: "deployment-key" });
    await writeFile(file, "ZUSE_MODEL=changed-file\nZUSE_API_KEY=changed-key\n");
    assert.equal(source.config().model, "deployment-model");
    assert.equal(source.config().apiKey, "deployment-key");
    const environment = new ModelConfigSource(join(root, "absent"), { ZUSE_MODEL: "env-model", ZUSE_API_KEY: "env-key" });
    assert.equal(environment.config().model, "env-model");
  } finally { await rm(root, { recursive: true, force: true }); }
});
