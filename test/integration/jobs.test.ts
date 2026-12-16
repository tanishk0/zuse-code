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
import { sweepSandboxes } from "../../src/sandbox/cache.js";
import { dockerCommand } from "../../src/sandbox/process.js";
import { DockerSandbox } from "../../src/sandbox/docker.js";
import { PostgresSessionStore } from "../../src/sessions/postgres-store.js";
import { jobSettings } from "../../src/jobs/config.js";
import { AgentWorker } from "../../src/jobs/worker.js";
import { RunQueue } from "../../src/jobs/queue.js";
import { finishRun } from "../../src/jobs/runs.js";
import type { AgentConfig } from "../../src/config.js";
import { ModelConfigSource } from "../../src/model-config.js";
import { executionReady } from "../../src/jobs/health.js";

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
  const received: Array<{ body: string; authorization?: string; url?: string }> = [];
  const server = createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += chunk; requests++;
    received.push({ body, authorization: req.headers.authorization, url: req.url });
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
  async function startWorker(source: AgentConfig | (() => AgentConfig) = model, notice?: (message: string) => void) {
    const worker = new AgentWorker(repository, objects, source, settings, notice); workers.push(worker); await worker.start(); return worker;
  }
  const terminal = (id: string) => until(async () => { const row = await repository.run(id, owner); return ["queued", "running"].includes(row.status) ? undefined : row; });
  return { url: url.href, root, received, storage, model, settings, repository, objects, owner, service, app, responses, workers, ids,
    requests: () => requests, session, startWorker, terminal, async close() {
      await app.close(); for (const worker of workers) await worker.close();
      await pool.query("UPDATE sandbox_cache SET idle_since=now()-interval '8 days'");
      await sweepSandboxes(pool, settings.executionHost);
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

test("a model timeout preserves a direct shell installation and its package volume", { timeout: 150000 }, async () => {
  const h = await harness();
  const previous = process.env.ZUSE_MODEL_IDLE_TIMEOUT_MS;
  const previousBudget = process.env.ZUSE_HOURLY_TOKENS;
  try {
    process.env.ZUSE_MODEL_IDLE_TIMEOUT_MS = "1500";
    // Include a full uncertain reservation and the follow-up in the test allowance.
    process.env.ZUSE_HOURLY_TOKENS = "100000";
    h.settings.leaseMs = 30000;
    await writeFile(join(h.root, "fixture", "package.json"), '{"name":"timeout-fixture","private":true}');
    const id = await h.session();
    await h.startWorker();
    h.responses.push(
      res => reply(res, { name: "exec_command", args: { cmd: "npm install is-number@7.0.0", yield_time_ms: 30000 } }),
      res => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write('data: {"id":"reply","model":"test","choices":[{"index":0,"delta":{"role":"assistant","content":"Checking."},"finish_reason":null}]}\n\n');
      });
    const first = await h.terminal(await h.service.start(h.owner, id, "Install a package and continue."));
    assert.equal(first.status, "timed_out", first.error);
    const firstEvents = await h.repository.events(first.id, h.owner);
    assert.match(JSON.stringify(firstEvents), /added 1 package/);
    const before = await dockerCommand(["inspect", "--format", "{{.Id}}", "zuse-session-" + id + "-" + first.lease_token]);
    h.responses.push(res => reply(res, { name: "installDependencies", args: {} }),
      res => reply(res, { name: "exec_command", args: { cmd: "node -p 'require(\"is-number\")(42)' && echo package-ready" } }),
      res => reply(res));
    const second = await h.terminal(await h.service.start(h.owner, id, "Verify without reinstalling."));
    assert.equal(second.status, "completed", second.error);
    assert.equal(await dockerCommand(["inspect", "--format", "{{.Id}}", "zuse-session-" + id + "-" + second.lease_token]), before);
    const events = JSON.stringify(await h.repository.events(second.id, h.owner));
    assert.match(events, /Reused installed npm dependencies/);
    assert.match(events, /package-ready/);
    assert.equal((await h.repository.pool.query("SELECT 1 FROM package_usage WHERE run_id=$1", [second.id])).rowCount, 0);
  } finally {
    if (previous === undefined) delete process.env.ZUSE_MODEL_IDLE_TIMEOUT_MS;
    else process.env.ZUSE_MODEL_IDLE_TIMEOUT_MS = previous;
    if (previousBudget === undefined) delete process.env.ZUSE_HOURLY_TOKENS;
    else process.env.ZUSE_HOURLY_TOKENS = previousBudget;
    await h.close();
  }
});

test("cold Next.js preview installs dependencies, renders, and reuses the workspace on the next turn",
  { skip: process.env.ZUSE_TEST_NEXT !== "1", timeout: 780000 }, async () => {
  const h = await harness();
  try {
    const workspace = join(h.root, "fixture");
    await mkdir(join(workspace, "pages"));
    await writeFile(join(workspace, "package.json"), JSON.stringify({
      name: "workspace-preview", private: true, scripts: { dev: "next dev" },
      dependencies: { next: "16", react: "19", "react-dom": "19" },
    }));
    await writeFile(join(workspace, "pages/index.js"), "export default function Page(){return <h1>Sandbox preview ready</h1>}");
    h.settings.leaseMs = 30000;
    const id = await h.session();
    // Fail one renewal during installation in this test's private schema. A sequence
    // advances even when the transaction rolls back, so the next heartbeat succeeds.
    await h.repository.pool.query(`
      CREATE SEQUENCE renewal_attempt;
      CREATE FUNCTION interrupt_once() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF EXISTS (SELECT 1 FROM events WHERE run_id=NEW.id AND type='tool.output'
          AND payload->>'text' LIKE '%Downloading npm dependencies%') THEN
          IF nextval('renewal_attempt')=1 THEN
            RAISE EXCEPTION 'simulated transient failure' USING ERRCODE='40001';
          END IF;
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER transient_renewal BEFORE UPDATE OF heartbeat_at ON runs
        FOR EACH ROW EXECUTE FUNCTION interrupt_once();`);
    const notices: string[] = [];
    await h.startWorker(h.model, message => notices.push(message));
    const run = async (tools: { name: string; args: object }[]) => {
      h.responses.push(...tools.map(tool => (res: ServerResponse) => reply(res, tool)), res => reply(res));
      const runId = await h.service.start(h.owner, id, "Check preview and the workspace");
      const row = await until(async () => {
        const result = await h.repository.run(runId, h.owner);
        return ["queued", "running"].includes(result.status) ? undefined : result;
      }, 720000);
      const events = (await h.repository.events(runId, h.owner)).map(e => e.payload);
      const completed = events.filter(e => e.type === "tool.completed");
      assert.equal(row.status, "completed", JSON.stringify({ error: row.error, completed }));
      assert.equal(completed.length, tools.length);
      assert.ok(completed.every(e => !e.isError), JSON.stringify(completed));
      return events;
    };
    const preview = { name: "browser_open", args: { command: "npm run dev -- --port 3000", url: "http://localhost:3000/" } };
    const first = await run([preview, { name: "browser_snapshot", args: {} }]);
    assert.match(JSON.stringify(first), /Installing missing preview dependency: next/);
    assert.match(JSON.stringify(first), /HTTP 200/);
    assert.match(JSON.stringify(first), /Sandbox preview ready/);
    assert.match(notices.join(" "), /40001.*renewal recovered/);
    const usage = async () => (await h.repository.pool.query("SELECT coalesce(sum(requests),0)::int AS n FROM package_usage")).rows[0].n;
    const downloads = await usage();
    assert.ok(downloads > 0);
    const second = await run([{ name: "installDependencies", args: {} },
      { name: "exec_command", args: { cmd: "test -x node_modules/.bin/next && test -s package-lock.json && echo deps-retained" } },
      { name: "browser_snapshot", args: {} }]);
    assert.match(JSON.stringify(second), /Reused installed npm dependencies/);
    assert.equal(await usage(), downloads, "a matching install must not access the registry again");
    assert.match(JSON.stringify(second), /deps-retained/);
    assert.match(JSON.stringify(second), /Sandbox preview ready/);
  } finally { await h.close(); }
});

test("preview cleanup timeout replaces only the container and preserves the preceding shell edit", { timeout: 180000 }, async t => {
  const h = await harness();
  try {
    const id = await h.session();
    h.settings.leaseMs = 30000;
    await h.startWorker();
    let failCleanup = false;
    let timeouts = 0;
    // Simulate an unconfirmed docker exec after browser_open returns an error.
    // Keep real Docker, storage, lease checks and the worker tool loop in use.
    const prototype = DockerSandbox.prototype as unknown as { controlTools(action?: string): Promise<string> };
    const control = prototype.controlTools;
    t.mock.method(prototype, "controlTools", async function (this: DockerSandbox, action = "kill") {
      if (failCleanup && action === "kill" && this.name.startsWith("zuse-session-" + id)) {
        failCleanup = false;
        timeouts++;
        throw new Error("Docker operation timed out.");
      }
      return control.call(this, action);
    });
    const preview = (res: ServerResponse) => {
      failCleanup = true;
      reply(res, { name: "browser_open", args: { url: "https://example.com" } });
    };
    const edit = (res: ServerResponse) => reply(res, { name: "exec_command", args: {
      cmd: "echo saved-before-preview > landing.txt; sleep 120", yield_time_ms: 500,
    } });
    const read = (res: ServerResponse) => reply(res, { name: "read", args: { path: "landing.txt" } });
    h.responses.push(edit, preview, read, res => reply(res, { name: "exec_command", args: { cmd: "cat landing.txt" } }), res => reply(res));
    const run = await h.service.start(h.owner, id, "Check preview recovery");
    const row = await h.terminal(run);
    assert.equal(row.status, "completed", row.error);
    const results = (await h.repository.events(run, h.owner)).map(e => e.payload).filter(e => e.type === "tool.completed");
    assert.equal(timeouts, 1);
    assert.deepEqual(results.map(e => e.isError), [false, true, false, false]);
    assert.match(results[1].text, /Docker operation timed out.*localhost.*Restored the workspace/s);
    for (const result of results.slice(2)) assert.match(result.text, /saved-before-preview/);
    assert.equal(h.requests(), 5);

    // A second failure in one run stops the loop, leaving the session resumable.
    h.responses.push(edit, preview, edit, preview);
    const failed = await h.terminal(await h.service.start(h.owner, id, "Check recovery limit"));
    assert.equal(failed.status, "failed");
    assert.match(failed.error, /Continue in this session/);
    assert.equal(h.requests(), 9);
    assert.equal(timeouts, 3);
    h.responses.push(read, res => reply(res));
    const resumed = await h.terminal(await h.service.start(h.owner, id, "Continue"));
    assert.equal(resumed.status, "completed", resumed.error);
    const resumedRead = (await h.repository.events(resumed.id, h.owner)).map(e => e.payload).find(e => e.type === "tool.completed");
    assert.equal(resumedRead?.isError, false);
    assert.match(resumedRead.text, /saved-before-preview/);
  } finally { await h.close(); }
});

test("warm processes and dependencies survive follow-ups, idle shutdown and cache expiry", { timeout: 180000 }, async () => {
  const h = await harness();
  try {
    const id = await h.session();
    await h.startWorker();
    const run = async (name: string, args: object) => {
      h.responses.push(res => reply(res, { name, args }), res => reply(res));
      const row = await h.terminal(await h.service.start(h.owner, id, "Test " + name));
      assert.equal(row.status, "completed", row.error);
      return "zuse-session-" + id + "-" + row.lease_token;
    };
    const first = await run("exec_command", { cmd: "token=warm; read line; echo received-$line", yield_time_ms: 200 });
    const result = JSON.parse(h.received.at(-1)!.body).messages.at(-1).content;
    const session_id = Number(JSON.stringify(result).match(/session_id\D+(\d+)/)?.[1]);
    assert.ok(session_id);
    const inspect = (name: string) => dockerCommand(["inspect", "--format", "{{.Id}}", name]);
    const firstId = await inspect(first);
    const second = await run("write_stdin", { session_id, chars: "followup\n" });
    assert.equal(await inspect(second), firstId);
    assert.match(h.received.at(-1)!.body, /received-followup/);
    const third = await run("exec_command", { cmd: 'echo retained-dependency >node_modules/proof; echo source >saved; echo state-$token' });
    assert.match(JSON.stringify(JSON.parse(h.received.at(-1)!.body).messages.at(-1)), /state-warm/);
    const review = await h.service.reviews.create(h.owner, id);
    assert.equal(review.verification.commands.length, 2);
    assert.equal(review.verification.commands[0]!.command, "token=warm; read line; echo received-$line");
    assert.match(review.verification.commands[0]!.output, /received-followup/);
    const age = async (hours: number) => {
      await h.repository.pool.query("UPDATE sandbox_cache SET idle_since=now()-$1*interval '1 hour' WHERE session_id=$2", [hours, id]);
      await sweepSandboxes(h.repository.pool, h.settings.executionHost);
    };
    await age(1);
    assert.equal((await dockerCommand(["inspect", "--format", "{{.State.Status}}", third])).trim(), "exited");
    const fourth = await run("exec_command", { cmd: 'test -z "$token" && cat saved node_modules/proof' });
    assert.equal(await inspect(fourth), firstId);
    assert.match(JSON.stringify(JSON.parse(h.received.at(-1)!.body).messages.at(-1)), /source.*retained-dependency/);
    await age(25);
    await assert.rejects(inspect(fourth), /no such/i);
    const fifth = await run("exec_command", { cmd: "cat saved node_modules/proof" });
    assert.notEqual(await inspect(fifth), firstId);
    assert.match(JSON.stringify(JSON.parse(h.received.at(-1)!.body).messages.at(-1)), /source.*retained-dependency/);
    await run("write", { path: "package.json", content: "{}" });
    await run("exec_command", { cmd: "test ! -e node_modules/proof && test -f package.json && echo invalidated" });
    assert.match(JSON.stringify(JSON.parse(h.received.at(-1)!.body).messages.at(-1)), /invalidated/);
    await age(169);
    await assert.rejects(dockerCommand(["volume", "inspect", "zuse-session1-deps-" + id]), /no such/i);
  } finally { await h.close(); }
});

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
    h.responses.push((res) => reply(res, { name: "exec_command", args: { cmd: "echo partial > /workspace/partial.txt; echo crash-ready; sleep 30" } }));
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
    await assert.rejects(stale.commit([], "must not publish", async () => { throw new Error("Should not reach workspace capture."); }), /lease/);
    await stale.close();
    assert.equal((await h.repository.session(session, h.owner)).checkpoint_id, checkpoint);
    assert.equal(await finishRun(h.repository, run, claimed.lease_token, "completed"), false);
    h.responses.push((res) => reply(res, { name: "exec_command", args: { cmd: "test ! -f /workspace/partial.txt && echo restored-without-replay; sleep 2" } }), (res) => reply(res));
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
    h.responses.push((res) => reply(res, { name: "exec_command", args: { cmd: "sleep 2; echo continued-with-current-deadline" } }), (res) => reply(res));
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
    h.responses.push((res) => reply(res, { name: "exec_command", args: { cmd: "echo saved-before-stop > progress; echo deadline-ready; sleep 30" } }));
    const run = await h.service.start(h.owner, session, "Run the waiting command.");
    await h.startWorker();
    await until(async () => JSON.stringify(await h.repository.events(run, h.owner)).includes("deadline-ready") ? true : undefined);
    assert.equal((await h.repository.run(run, h.owner)).status, "running");
    await h.service.cancel(h.owner, run);
    const completed = await h.terminal(run);
    assert.equal(completed.status, "cancelled");
    assert.equal(h.requests(), 1);
    assert.ok((await h.repository.events(run, h.owner)).some((event) => event.type === "tool.started"));
    const { dockerCommand } = await import("../../src/sandbox/process.js");
    await assert.rejects(dockerCommand(["inspect", `zuse-session-${session}-${completed.lease_token}`]), /no such/i);
    h.responses.push(res => reply(res, { name: "read", args: { path: "progress" } }), res => reply(res));
    const resumed = await h.service.start(h.owner, session, "Continue.");
    assert.equal((await h.terminal(resumed)).status, "completed");
    assert.match(JSON.stringify(await h.repository.events(resumed, h.owner)), /saved-before-stop/);
  } finally { await h.close(); }
});

test("the same saved session survives days away, live model/key/endpoint rotation and invalid credentials", { timeout: 120000 }, async () => {
  const h = await harness();
  const file = join(h.root, ".env");
  async function configure(model: string, key: string, baseUrl = h.model.baseUrl) {
    await writeFile(file, `ZUSE_MODEL=${model}\nZUSE_API_KEY=${key}\nZUSE_BASE_URL=${baseUrl}\nZUSE_CONTEXT_WINDOW=32768\nZUSE_MAX_OUTPUT_TOKENS=2048\n`);
  }
  try {
    await configure("first-model", "first-key");
    const source = new ModelConfigSource(file, {});
    const service = new SessionService(h.repository, h.objects, () => source.settings(), new Map());
    const session = await h.session();
    const worker = await h.startWorker(() => source.config());
    await executionReady(worker.transport);
    h.responses.push((res) => reply(res, { name: "write", args: { path: "remember.txt", content: "persist-across-days" } }), (res) => reply(res));
    const first = await service.start(h.owner, session, "Remember persist-across-days in a file.");
    assert.equal((await h.terminal(first)).status, "completed");
    const checkpoint = (await h.repository.session(session, h.owner)).checkpoint_id;
    // Expired timestamps must not invalidate a committed workspace. Also emulate an old
    // model whose saved reservation exceeds today's allowance: submission must use today's model.
    await h.repository.pool.query("UPDATE sessions SET updated_at=now()-interval '10 days',model_config=jsonb_set(model_config,'{contextWindow}','1048576') WHERE id=$1", [session]);
    await h.repository.pool.query("UPDATE checkpoints SET created_at=now()-interval '10 days' WHERE id=$1", [checkpoint]);
    await h.repository.pool.query(`INSERT INTO model_requests(id,owner_id,run_id,model,reserved_tokens,charged_tokens,created_at,expires_at)
      VALUES($1,$2,$3,'crashed-old-model',1048576,1048576,now()-interval '10 days',now()-interval '1 second')`, [randomUUID(), h.owner, first]);
    await configure("second-model", "replacement-key", h.model.baseUrl.replace("/v1", "/rotated/v1"));
    h.responses.push((res) => reply(res, { name: "read", args: { path: "remember.txt" } }), (res) => reply(res));
    const second = await service.start(h.owner, session, "Read the file I asked you to remember.");
    assert.equal((await h.terminal(second)).status, "completed");
    assert.match(h.received[2]!.body, /Remember persist-across-days/);
    assert.equal(JSON.parse(h.received[2]!.body).model, "second-model");
    assert.equal(h.received[2]!.authorization, "Bearer replacement-key");
    assert.equal(h.received[2]!.url, "/rotated/v1/chat/completions");
    assert.match(JSON.stringify(await h.repository.events(second, h.owner)), /persist-across-days/);
    assert.equal((await h.repository.session(session, h.owner)).model_config.model, "second-model");
    const stableCheckpoint = (await h.repository.session(session, h.owner)).checkpoint_id;
    await configure("second-model", "");
    const invalid = await service.start(h.owner, session, "Try with the missing key.");
    assert.equal((await h.terminal(invalid)).status, "failed");
    assert.equal((await h.repository.session(session, h.owner)).checkpoint_id, stableCheckpoint);
    await configure("third-model", "fixed-key");
    h.responses.push((res) => reply(res, { name: "read", args: { path: "remember.txt" } }), (res) => reply(res));
    const recovered = await service.start(h.owner, session, "Continue after fixing the key.");
    assert.equal((await h.terminal(recovered)).status, "completed");
    assert.equal(h.received[4]!.authorization, "Bearer fixed-key");
    const history = JSON.stringify(await service.history(h.owner, session));
    assert.match(history, /Remember persist-across-days/);
    assert.ok(!history.includes("replacement-key"));
  } finally { await h.close(); }
});

test("abandoned imports recover in the same session and a live import lock is respected", { timeout: 60000 }, async () => {
  const h = await harness();
  try {
    const row = await h.repository.create(h.owner, "fixture", "Interrupted initial import", h.model);
    h.ids.push(row.id);
    const locked = await PostgresSessionStore.open(h.repository, h.objects, row.id, h.owner);
    try {
      await assert.rejects(h.service.start(h.owner, row.id, "Continue import."), /already in use/);
      assert.equal((await h.repository.session(row.id, h.owner)).status, "initializing");
      await h.repository.pool.query("UPDATE sessions SET updated_at=now()-interval '10 days' WHERE id=$1", [row.id]);
      const worker = await h.startWorker();
      await worker.reconcile();
      assert.equal((await h.repository.session(row.id, h.owner)).status, "initializing", "live import must not be reclaimed");
    } finally { await locked.close(); }
    await h.workers[0]!.reconcile();
    assert.equal((await h.repository.session(row.id, h.owner)).status, "failed");
    h.responses.push((res) => reply(res, { name: "read", args: { path: "original.txt" } }), (res) => reply(res));
    const run = await h.service.start(h.owner, row.id, "Continue the interrupted import.");
    assert.equal((await h.terminal(run)).status, "completed");
    assert.equal((await h.repository.session(row.id, h.owner)).status, "ready");
    assert.match(JSON.stringify(await h.repository.events(run, h.owner)), /saved/);
  } finally { await h.close(); }
});

test("a model change continues an unfinished task without redoing committed work", { timeout: 90000 }, async () => {
  const h = await harness();
  try {
    const session = await h.session();
    let current = { ...h.model };
    const service = new SessionService(h.repository, h.objects, () => current, new Map());
    await h.startWorker(() => current);
    h.responses.push(
      (res) => reply(res, { name: "exec_command", args: { cmd: "printf 'completed-once\\n' >> step-one.txt" } }),
      (res) => reply(res, { name: "read", args: { path: "missing-file.txt" } }),
      (res) => reply(res, { name: "read", args: { path: "missing-file.txt" } }),
      (res) => reply(res, { name: "read", args: { path: "missing-file.txt" } }),
    );
    const interrupted = await service.start(h.owner, session, "Complete step one exactly once, then complete step two and verify both files.");
    const stopped = await h.terminal(interrupted);
    assert.equal(stopped.status, "failed");
    assert.match(stopped.error, /Stopped a tool loop/);
    assert.equal(h.requests(), 4, "the repeated failed reads must not request another model turn");
    current = { ...current, model: "replacement-model", apiKey: "replacement-key", baseUrl: current.baseUrl.replace("/v1", "/replacement/v1") };
    h.responses.push(
      (res) => reply(res, { name: "exec_command", args: { cmd: "test $(wc -l < step-one.txt) -eq 1 && printf 'step-two-complete\\n' > step-two.txt && echo resumed-without-repeating-step-one" } }),
      (res) => reply(res, { name: "exec_command", args: { cmd: "test $(wc -l < step-one.txt) -eq 1 && grep -q step-two-complete step-two.txt && echo both-steps-verified" } }),
      (res) => reply(res),
    );
    const resumed = await service.start(h.owner, session, "Continue the unfinished task from where you stopped.");
    assert.equal((await h.terminal(resumed)).status, "completed");
    const body = h.received[4]!.body;
    assert.match(body, /Complete step one exactly once/);
    assert.match(body, /completed-once/);
    assert.match(body, /Completed actions in this history are already reflected in these files/);
    assert.match(body, /The previous run ended with status failed: Stopped a tool loop/);
    assert.equal(JSON.parse(body).model, "replacement-model");
    const events = JSON.stringify(await h.repository.events(resumed, h.owner));
    assert.match(events, /resumed-without-repeating-step-one/);
    assert.match(events, /both-steps-verified/);
  } finally { await h.close(); }
});
