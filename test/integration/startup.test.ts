// Exercises the real local supervisor with isolated storage and no provider calls.
import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { DeleteBucketCommand } from "@aws-sdk/client-s3";
import { database } from "../../src/db/database.js";
import { ObjectStorage } from "../../src/storage/s3.js";

test("local startup supervises crashed API and worker processes and shuts down cleanly", { timeout: 120000 }, async () => {
  const identity = randomUUID().replaceAll("-", "");
  const schema = `startup_${identity}`, bucket = `zuse-startup-${identity}`;
  const url = new URL("postgresql://zuse:zuse-local-development@127.0.0.1:54329/zuse");
  const admin = database(url.href); await admin.query(`CREATE SCHEMA ${schema}`);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const listener = createServer().listen(0, "127.0.0.1"); await once(listener, "listening");
  const address = listener.address(); assert.ok(address && typeof address !== "string");
  const port = address.port; await new Promise<void>((accept) => listener.close(() => accept()));
  const objects = new ObjectStorage({ endpoint: "http://127.0.0.1:9000", bucket, region: "us-east-1",
    accessKeyId: "zuse-local", secretAccessKey: "zuse-local-development", forcePathStyle: true });
  let supervisor: ChildProcess | undefined;
  let output = "";
  const started: Array<{ file: string; pid: number }> = [];
  async function until(check: () => Promise<boolean> | boolean) {
    for (let i = 0; i < 350; i++) {
      if (supervisor?.exitCode !== null && supervisor?.exitCode !== undefined) throw new Error(`Supervisor exited: ${output}`);
      if (await check()) return;
      await delay(100);
    }
    throw new Error(`Supervisor did not recover: ${output}`);
  }
  async function ready() {
    try { return (await fetch(`http://127.0.0.1:${port}/readyz`, { signal: AbortSignal.timeout(3000) })).ok; }
    catch { return false; }
  }
  try {
    supervisor = fork("src/start-local.ts", [], { execArgv: ["--import", "tsx"], stdio: ["ignore", "pipe", "pipe", "ipc"], env: {
      ...process.env, DATABASE_URL: url.href, REDIS_URL: "redis://127.0.0.1:16379", ZUSE_QUEUE_PREFIX: `startup_${identity}`,
      ZUSE_EXECUTION_HOST: `startup_${identity}`, ZUSE_S3_ENDPOINT: "http://127.0.0.1:9000", ZUSE_S3_BUCKET: bucket,
      ZUSE_S3_REGION: "us-east-1", ZUSE_S3_ACCESS_KEY_ID: "zuse-local", ZUSE_S3_SECRET_ACCESS_KEY: "zuse-local-development", ZUSE_S3_FORCE_PATH_STYLE: "true",
      ZUSE_AUTH_MODE: "development", ZUSE_API_TOKEN: "s".repeat(48), HOST: "127.0.0.1", PORT: String(port),
      ZUSE_MODEL: "scripted-no-live-provider", ZUSE_API_KEY: "fake-key", ZUSE_BASE_URL: "http://127.0.0.1:1/v1",
    } });
    supervisor.on("message", (value) => {
      const message = value as { type?: string; file: string; pid: number };
      if (message.type === "zuse.child.started") started.push(message);
    });
    supervisor.stdout?.on("data", (chunk: Buffer) => { output = (output + chunk).slice(-6000); });
    supervisor.stderr?.on("data", (chunk: Buffer) => { output = (output + chunk).slice(-6000); });
    await until(ready);
    for (const file of ["src/api/server.ts", "src/jobs/main.ts"]) {
      const previous = started.findLast((entry) => entry.file === file); assert.ok(previous);
      process.kill(previous.pid, "SIGKILL");
      await until(() => started.some((entry) => entry.file === file && entry.pid !== previous.pid));
      await until(ready);
    }
    const exited = once(supervisor, "exit");
    supervisor.send({ type: "zuse.shutdown" });
    const [code] = await exited;
    assert.equal(code, 0, output);
  } finally {
    if (supervisor && supervisor.exitCode === null) {
      const exited = once(supervisor, "exit");
      supervisor.send({ type: "zuse.shutdown" }); await exited;
    }
    await objects.client.send(new DeleteBucketCommand({ Bucket: bucket })).catch(() => {}); objects.close();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end();
  }
});
