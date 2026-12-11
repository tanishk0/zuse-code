// Verifies durable outbox delivery, duplicate suppression, timeouts and forced worker-crash recovery with real infrastructure.
import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { DeleteBucketCommand } from "@aws-sdk/client-s3";
import { createApp } from "../../src/api/app.js";
import { SessionService } from "../../src/api/service.js";
import { database, migrate } from "../../src/db/database.js";
import { Repository } from "../../src/db/repository.js";
import { ObjectStorage } from "../../src/storage/s3.js";
import { DockerSandbox } from "../../src/sandbox/docker.js";
import { PostgresSessionStore } from "../../src/sessions/postgres-store.js";
import { jobSettings } from "../../src/jobs/config.js";
import { AgentWorker } from "../../src/jobs/worker.js";
import { RunQueue } from "../../src/jobs/queue.js";
import { finishRun } from "../../src/jobs/runs.js";
import type { AgentConfig } from "../../src/config.js";

function reply(res: ServerResponse, tool?: { name: string; args: object }) {
  const delta = tool ? { role: "assistant", tool_calls: [{ index: 0, id: `call-${randomUUID()}`, type: "function",
    function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] } : { role: "assistant", content: "Verified." };
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(`data: ${JSON.stringify({ id: "reply", model: "test", choices: [{ index: 0, delta, finish_reason: tool ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })}\n\ndata: [DONE]\n\n`);
}
async function until<T>(check: () => Promise<T | undefined>, timeout = 45000): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const result = await check(); if (result !== undefined) return result; await delay(100); }
  throw new Error("Timed out waiting for durable job state.");
}
async function harness() {
  const url = new URL("postgresql://zuse:zuse-local-development@127.0.0.1:54329/zuse");
  const schema = `jobs_${randomUUID().replaceAll("-", "")}`;
  const admin = database(url.href); await admin.query(`CREATE SCHEMA ${schema}`);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const pool = database(url.href); await migrate(pool);
  const root = await mkdtemp(join(tmpdir(), "zuse-jobs-")); const workspace = join(root, "fixture"); await mkdir(workspace);
  await writeFile(join(workspace, "original.txt"), "saved");
  const storage = { endpoint: "http://127.0.0.1:9000", bucket: `zuse-jobs-${randomUUID()}`, region: "us-east-1",
    accessKeyId: "zuse-local", secretAccessKey: "zuse-local-development", forcePathStyle: true };
  const objects = new ObjectStorage(storage); await objects.initialize();
  const responses: Array<(res: ServerResponse) => void> = []; let requests = 0;
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume */ } requests++;
    const next = responses.shift(); if (next) next(res); else { res.writeHead(500); res.end("Unexpected model request."); }
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const model: AgentConfig = { apiKey: "job-test-key", model: "test", baseUrl: `http://127.0.0.1:${address.port}/v1`,
    contextWindow: 32768, maxTokens: 4096, timeoutMs: 30000 };
  const settings = { ...jobSettings({ REDIS_URL: "redis://127.0.0.1:16379" }),
    prefix: `jobs_${randomUUID().replaceAll("-", "")}`, pollMs: 100, leaseMs: 5000, lockDuration: 3000, stalledInterval: 1000 };
  const repository = new Repository(pool); const owner = randomUUID(); await repository.user(owner);
  const service = new SessionService(repository, objects, model, new Map([["fixture", workspace]]));
  const app = createApp(service, new Map([["t".repeat(48), owner]]));
  const ids: string[] = []; const workers: AgentWorker[] = [];
  async function session(timeoutMs = model.timeoutMs) {
    const creator = new SessionService(repository, objects, { ...model, timeoutMs }, new Map([["fixture", workspace]]));
    const row = await creator.create(owner, "fixture", "Durable worker test"); ids.push(row.id); return row.id as string;
  }
  async function startWorker() {
    const worker = new AgentWorker(repository, objects, model, settings); workers.push(worker); await worker.start(); return worker;
  }
  const terminal = (id: string) => until(async () => { const row = await repository.run(id, owner); return ["queued", "running"].includes(row.status) ? undefined : row; });
  return { url: url.href, storage, model, settings, repository, objects, owner, service, app, responses, workers, ids,
    requests: () => requests, session, startWorker, terminal, async close() {
      await app.close(); for (const worker of workers) await worker.close();
      const broker = new RunQueue(repository, settings); await broker.queue.obliterate({ force: true }); await broker.close();
      for (const id of ids) {
        const runs = await pool.query("SELECT lease_token FROM runs WHERE session_id=$1 AND lease_token IS NOT NULL", [id]);
        for (const run of runs.rows) await DockerSandbox.removeSessionContainer(id, run.lease_token);
        await DockerSandbox.removeSessionContainer(id); await objects.removeSession(id);
      }
      await objects.client.send(new DeleteBucketCommand({ Bucket: storage.bucket })); objects.close();
      const stopped = new Promise<void>((accept) => server.close(() => accept())); server.closeAllConnections(); await stopped;
      await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); await rm(root, { recursive: true, force: true });
    } };
}

test("accepted work survives API exit, failed broker publication and missing Redis jobs; duplicates never reexecute tools", { timeout: 150000 }, async () => {
  const h = await harness();
  try {
    const session = await h.session();
    h.responses.push((res) => reply(res, { name: "write", args: { path: "proof.txt", content: "durable" } }), (res) => reply(res));
    const accepted = await h.app.inject({ method: "POST", url: `/sessions/${session}/runs`, headers: { authorization: `Bearer ${"t".repeat(48)}` }, payload: { instruction: "Write the proof file." } });
    assert.equal(accepted.statusCode, 202, accepted.body); const run = accepted.json().run_id as string;
    await h.app.close();
    assert.equal((await h.repository.run(run, h.owner)).status, "queued"); assert.equal(h.requests(), 0);
    // A real disconnected publisher fails, but the database submission remains recoverable.
    const offline = new RunQueue(h.repository, h.settings); await offline.queue.waitUntilReady(); await offline.queue.disconnect();
    await offline.publishOnce();
    assert.ok((await h.repository.pool.query("SELECT last_error FROM run_outbox WHERE run_id=$1", [run])).rows[0].last_error);
    await offline.close();
    const worker = await h.startWorker();
    assert.equal((await h.terminal(run)).status, "completed"); assert.equal(h.requests(), 2);
    const duplicate = await worker.transport.queue.add("run", { runId: run }, { jobId: `duplicate-${randomUUID()}` });
    await until(async () => (await duplicate.getState()) === "completed" ? true : undefined);
    assert.equal(h.requests(), 2);
    assert.equal((await h.repository.pool.query("SELECT count(*) FROM events WHERE run_id=$1 AND type='run.finished'", [run])).rows[0].count, "1");
    await worker.worker.pause();
    const second = await new SessionService(h.repository, h.objects, h.model, new Map()).start(h.owner, session, "Continue after broker state loss.");
    await worker.transport.publishOnce();
    const job = await worker.transport.queue.getJob(second); assert.ok(job); await job.remove();
    await worker.transport.publishOnce(); assert.ok(await worker.transport.queue.getJob(second));
    h.responses.push((res) => reply(res)); worker.worker.resume();
    assert.equal((await h.terminal(second)).status, "completed");
    await worker.worker.pause();
    const cancelled = await new SessionService(h.repository, h.objects, h.model, new Map()).start(h.owner, session, "Must never execute.");
    await h.repository.requestCancel(cancelled, h.owner);
    const before = h.requests();
    const cancelledJob = await worker.transport.queue.add("run", { runId: cancelled }, { jobId: `cancelled-${randomUUID()}` });
    worker.worker.resume(); await until(async () => (await cancelledJob.getState()) === "completed" ? true : undefined);
    assert.equal((await h.repository.run(cancelled, h.owner)).status, "cancelled"); assert.equal(h.requests(), before);
  } finally { await h.close(); }
});

test("a killed worker is fenced and cleaned up without replaying its partial command", { timeout: 120000 }, async () => {
  const h = await harness(); let child: ChildProcess | undefined;
  try {
    const session = await h.session();
    const run = await h.service.start(h.owner, session, "Run one command.");
    h.responses.push((res) => reply(res, { name: "bash", args: { command: "echo partial > /workspace/partial.txt; echo crash-ready; sleep 30" } }));
    child = fork(fileURLToPath(new URL("../support/job-worker.ts", import.meta.url)), [JSON.stringify({ url: h.url, storage: h.storage, settings: h.settings, model: h.model })],
      { execArgv: ["--import", "tsx"], stdio: ["ignore", "pipe", "pipe", "ipc"] });
    child.stdout?.resume(); let errors = ""; child.stderr?.on("data", (chunk: Buffer) => { errors += chunk.toString(); });
    await until(async () => {
      if (child!.exitCode !== null) throw new Error(`Worker exited: ${errors}`);
      const events = await h.repository.events(run, h.owner);
      return JSON.stringify(events).includes("crash-ready") ? true : undefined;
    });
    const claimed = await h.repository.run(run, h.owner);
    const exited = once(child, "exit"); child.kill("SIGKILL"); await exited;
    const worker = await h.startWorker();
    assert.equal((await h.terminal(run)).status, "failed"); assert.equal(h.requests(), 1);
    await assert.rejects(import("../../src/sandbox/process.js").then(({ dockerCommand }) => dockerCommand(["inspect", `zuse-session-${session}-${claimed.lease_token}`])), /no such/i);
    const stale = await PostgresSessionStore.open(h.repository, h.objects, session, h.owner);
    const checkpoint = stale.state.checkpoint!.id;
    stale.setFence(run, claimed.lease_token);
    await assert.rejects(stale.verifyFence(), /lease/);
    await assert.rejects(stale.commit("stale history", "must not publish", async () => { throw new Error("Should not reach workspace capture."); }), /lease/);
    await stale.close();
    assert.equal((await h.repository.session(session, h.owner)).checkpoint_id, checkpoint);
    assert.equal(await finishRun(h.repository, run, claimed.lease_token, "completed"), false);
    h.responses.push((res) => reply(res, { name: "bash", args: { command: "test ! -f /workspace/partial.txt && echo restored-without-replay; sleep 2" } }), (res) => reply(res));
    const followup = await h.service.start(h.owner, session, "Verify the restored checkpoint.");
    await until(async () => JSON.stringify(await h.repository.events(followup, h.owner)).includes("restored-without-replay") ? true : undefined);
    const fresh = await h.repository.run(followup, h.owner);
    await DockerSandbox.removeSessionContainer(session, claimed.lease_token);
    const { dockerCommand } = await import("../../src/sandbox/process.js");
    assert.ok(await dockerCommand(["inspect", `zuse-session-${session}-${fresh.lease_token}`]), "old cleanup must not remove the new attempt");
    assert.equal((await h.terminal(followup)).status, "completed");
    assert.match(JSON.stringify(await h.repository.events(followup, h.owner)), /restored-without-replay/);
    const duplicate = await worker.transport.queue.add("run", { runId: run }, { jobId: `old-${randomUUID()}` });
    await until(async () => (await duplicate.getState()) === "completed" ? true : undefined);
    assert.equal(h.requests(), 3);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) { const exit = once(child, "exit"); child.kill("SIGKILL"); await exit; }
    await h.close();
  }
});

test("old saved timeouts cannot interrupt active work and no deadline is assigned", { timeout: 60000 }, async () => {
  const h = await harness();
  try {
    const session = await h.session(1000);
    h.responses.push((res) => reply(res, { name: "bash", args: { command: "sleep 2; echo continued-with-current-deadline" } }), (res) => reply(res));
    const run = await h.service.start(h.owner, session, "Continue the saved task.");
    await h.startWorker();
    const completed = await h.terminal(run);
    assert.equal(completed.status, "completed", completed.error);
    assert.equal(completed.deadline_at, null);
    assert.equal((await h.repository.session(session, h.owner)).model_config.timeoutMs, h.model.timeoutMs);
    assert.match(JSON.stringify(await h.repository.events(run, h.owner)), /continued-with-current-deadline/);
  } finally { await h.close(); }
});

test("Stop cancels a quiet active command without relying on a run deadline", { timeout: 60000 }, async () => {
  const h = await harness();
  try {
    h.model.timeoutMs = 1;
    const session = await h.session(1);
    h.responses.push((res) => reply(res, { name: "bash", args: { command: "echo deadline-ready; sleep 30" } }));
    const run = await h.service.start(h.owner, session, "Run the waiting command.");
    await h.startWorker();
    await until(async () => (await h.repository.events(run, h.owner)).some((event) => event.type === "tool.started") ? true : undefined);
    assert.equal((await h.repository.run(run, h.owner)).status, "running");
    await h.service.cancel(h.owner, run);
    const completed = await h.terminal(run);
    assert.equal(completed.status, "cancelled");
    assert.equal(h.requests(), 1);
    assert.ok((await h.repository.events(run, h.owner)).some((event) => event.type === "tool.started"));
    const { dockerCommand } = await import("../../src/sandbox/process.js");
    await assert.rejects(dockerCommand(["inspect", `zuse-session-${session}-${completed.lease_token}`]), /no such/i);
  } finally { await h.close(); }
});
