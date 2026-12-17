// Tests real PostgreSQL, S3 storage, HTTP ownership/validation and Docker-backed agent runs without using paid model tokens.
import assert from "node:assert/strict";
import { testArchive } from "../support/archive.js";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { DeleteBucketCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import { createApp } from "../../src/api/app.js";
import { SessionService } from "../../src/api/service.js";
import { database, migrate } from "../../src/db/database.js";
import { Repository } from "../../src/db/repository.js";
import { ObjectStorage } from "../../src/storage/s3.js";
import { PostgresSessionStore } from "../../src/sessions/postgres-store.js";
import type { AgentConfig } from "../../src/config.js";
import { sweepSandboxes } from "../../src/sandbox/cache.js";
import { AgentWorker } from "../../src/jobs/worker.js";
import { jobSettings } from "../../src/jobs/config.js";
import { inventoryStorage } from "../../src/quotas/inventory.js";
import { cleanStorage } from "../../src/storage/cleanup.js";

function reply(res: ServerResponse, tool?: { name: string; args: object }, text = "Task complete.") {
  const delta = tool ? { role: "assistant", tool_calls: [{ index: 0, id: `call-${randomUUID()}`, type: "function",
    function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] } : { role: "assistant", content: text };
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(`data: ${JSON.stringify({ id: "test-reply", model: "test", choices: [{ index: 0, delta,
    finish_reason: tool ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })}\n\ndata: [DONE]\n\n`);
}

test("PostgreSQL/S3 API validates ownership, executes follow-ups and restores without local authoritative files", { timeout: 180000 }, async () => {
  const url = new URL(process.env.ZUSE_TEST_DATABASE_URL ?? "postgresql://zuse:zuse-local-development@127.0.0.1:54329/zuse");
  const endpoint = new URL(process.env.ZUSE_TEST_S3_ENDPOINT ?? "http://127.0.0.1:9000");
  assert.ok(["localhost", "127.0.0.1"].includes(url.hostname) && ["localhost", "127.0.0.1"].includes(endpoint.hostname), "Integration tests only mutate local development infrastructure.");
  const schema = `test_${randomUUID().replaceAll("-", "")}`;
  const admin = database(url.href);
  await admin.query(`CREATE SCHEMA ${schema}`);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const pool = database(url.href);
  const root = await mkdtemp(join(tmpdir(), "zuse-api-test-"));
  const bucket = `zuse-test-${randomUUID()}`;
  const options = { endpoint: endpoint.href, bucket, region: "us-east-1", accessKeyId: "zuse-local", secretAccessKey: "zuse-local-development", forcePathStyle: true };
  const objects = new ObjectStorage(options);
  const repository = new Repository(pool);
  const owner = randomUUID(), other = randomUUID();
  const token = "a".repeat(48), otherToken = "b".repeat(48);
  const headers = { authorization: `Bearer ${token}` };
  const otherHeaders = { authorization: `Bearer ${otherToken}` };
  const responses: Array<(response: ServerResponse) => void> = [];
  const requests: string[] = [];
  const modelServer = createServer(async (req, res) => {
    let body = ""; for await (const data of req) body += String(data); requests.push(body);
    const respond = responses.shift();
    if (respond) respond(res); else { res.writeHead(500); res.end("Unexpected model request."); }
  });
  modelServer.listen(0, "127.0.0.1"); await once(modelServer, "listening");
  const address = modelServer.address(); assert.ok(address && typeof address !== "string");
  const config: AgentConfig = { apiKey: "test-model-key-not-saved", model: "test", baseUrl: `http://127.0.0.1:${address.port}/v1`, contextWindow: 32768, maxTokens: 4096, timeoutMs: 30000 };
  const workspace = join(root, "fixture"); await mkdir(workspace); await writeFile(join(workspace, "original.txt"), "host stays unchanged");
  const identities = new Map([[token, owner], [otherToken, other]]);
  let service = new SessionService(repository, objects, config, new Map([["fixture", workspace]]));
  let app = createApp(service, identities);
  const settings = { ...jobSettings({ REDIS_URL: "redis://127.0.0.1:16379" }), prefix: `test_${randomUUID().replaceAll("-", "")}`, pollMs: 100, lockDuration: 3000, stalledInterval: 1000 };
  const worker = new AgentWorker(repository, objects, config, settings);
  async function waitForRun(id: string) {
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline) {
      const run = await repository.run(id, owner);
      if (!["queued", "running"].includes(run.status)) return run;
      await delay(100);
    }
    throw new Error(`Run ${id} did not finish.`);
  }
  const sessionIds: string[] = [];
  try {
    await migrate(pool); await migrate(pool); await objects.initialize();
    assert.equal((await pool.query("SELECT count(*) FROM schema_migrations")).rows[0].count, "14");
    await repository.user(owner); await repository.user(other);
    await worker.start();
    assert.equal((await app.inject({ url: "/sessions" })).statusCode, 401);
    assert.equal((await app.inject({ url: "/usage" })).statusCode, 401);
    assert.equal((await app.inject({ url: "/readyz" })).statusCode, 200);
    assert.equal((await app.inject({ method: "POST", url: "/sessions", headers, payload: { workspace: "../../secrets" } })).statusCode, 400);
    assert.equal((await app.inject({ method: "POST", url: "/sessions", headers, payload: { workspace: "fixture", owner_id: other } })).statusCode, 400);
    const created = await app.inject({ method: "POST", url: "/sessions", headers, payload: { workspace: "fixture", title: "API test" } });
    assert.equal(created.statusCode, 201, created.body);
    const id = created.json().id as string; sessionIds.push(id);
    assert.ok(created.json().checkpoint_id);
    assert.equal((await app.inject({ url: "/sessions/not-a-uuid", headers })).statusCode, 400);
    assert.equal((await app.inject({ url: `/sessions/${id}`, headers: otherHeaders })).statusCode, 404);
    assert.equal((await app.inject({ url: `/sessions/${id}/history`, headers: otherHeaders })).statusCode, 404);
    assert.equal((await app.inject({ url: "/sessions", headers: otherHeaders })).json().length, 0);
    assert.equal((await app.inject({ method: "POST", url: `/sessions/${id}/runs`, headers, payload: { instruction: "   " } })).statusCode, 400);
    responses.push((res) => reply(res, { name: "write", args: { path: "remember.txt", content: "orchid-api-93" } }), (res) => reply(res));
    const concurrent = await Promise.all([1, 2].map(() => app.inject({ method: "POST", url: `/sessions/${id}/runs`, headers, payload: { instruction: "Remember orchid-api-93 in a file." } })));
    assert.deepEqual(concurrent.map((response) => response.statusCode).sort(), [202, 409], concurrent.map((response) => response.body).join("\n"));
    const run = concurrent.find((response) => response.statusCode === 202)!.json().run_id as string;
    await waitForRun(run);
    const result = await app.inject({ url: `/runs/${run}`, headers });
    assert.equal(result.json().status, "completed", result.body);
    const usage = (await app.inject({ url: "/usage", headers })).json();
    assert.equal("tokens" in usage, false);
    assert.equal("limits" in usage, false);
    assert.doesNotMatch(JSON.stringify(usage), /token/i);
    assert.ok(usage.percentUsed.hourly >= 0 && usage.percentUsed.hourly <= 100);
    assert.ok(usage.storedBytes > 0);
    assert.equal((await app.inject({ url: "/usage", headers: otherHeaders })).json().percentUsed.hourly, 0);
    const legacyKey = `sessions/${id}/legacy.jsonl`;
    await objects.putText(legacyKey, "old data");
    assert.equal(await inventoryStorage(pool, objects), 1);
    assert.equal(await inventoryStorage(pool, objects), 0);
    assert.equal((await app.inject({ url: `/runs/${run}`, headers: otherHeaders })).statusCode, 404);
    assert.equal((await app.inject({ method: "POST", url: `/runs/${run}/cancel`, headers: otherHeaders })).statusCode, 404);
    const events = (await app.inject({ url: `/runs/${run}/events`, headers })).json() as Array<{ sequence: string; type: string }>;
    assert.ok(events.some((event) => event.type === "tool.completed"));
    assert.ok(events.every((event, index) => index === 0 || BigInt(event.sequence) > BigInt(events[index - 1]!.sequence)));
    assert.ok(!JSON.stringify((await app.inject({ url: `/sessions/${id}/history`, headers })).json()).includes(config.apiKey));
    // New API/service instances reconstruct the runtime exclusively from PostgreSQL and S3.
    await app.close();
    service = new SessionService(repository, objects, config, new Map([["fixture", workspace]])); app = createApp(service, identities);
    responses.push((res) => reply(res, { name: "read", args: { path: "remember.txt" } }), (res) => reply(res));
    const followup = await app.inject({ method: "POST", url: `/sessions/${id}/runs`, headers, payload: { instruction: "Read the value saved in the previous message." } });
    assert.equal(followup.statusCode, 202, followup.body);
    await waitForRun(followup.json().run_id);
    assert.ok(requests[2]?.includes("Remember orchid-api-93 in a file."));
    const followupEvents = (await app.inject({ url: `/runs/${followup.json().run_id}/events`, headers })).body;
    assert.match(followupEvents, /orchid-api-93/);
    const versionsAfterRead = (await pool.query("SELECT * FROM checkpoints WHERE session_id=$1 ORDER BY created_at", [id])).rows;
    assert.equal(versionsAfterRead.filter(v => v.workspace_key).length, 2, "only import and write need bundles");
    assert.equal(versionsAfterRead.at(-1).workspace_key, null);
    assert.ok(versionsAfterRead.every(v => v.git_commit && !v.history_key));
    assert.equal(new Set(versionsAfterRead.map(v => v.history_hash)).size, versionsAfterRead.length);
    const entries = await pool.query("SELECT head,parent,entry FROM session_entries WHERE session_id=$1", [id]);
    for (const row of entries.rows) {
      const entry = JSON.parse(row.entry);
      assert.equal(row.head, entry.id);
      if (entry.parentId) assert.equal(row.parent, entry.parentId);
    }
    assert.equal(entries.rows.filter(r => JSON.parse(r.entry).type === "session").length, 1);
    assert.equal(entries.rows.filter(r => JSON.parse(r.entry).message?.role === "user").length, 2);
    assert.equal((await pool.query("SELECT 1 FROM runs WHERE session_id=$1 AND history_key IS NOT NULL", [id])).rowCount, 0);
    assert.equal(await readFile(join(workspace, "original.txt"), "utf8"), "host stays unchanged");
    // Verify database and advisory-lock protection independently of HTTP checks.
    await worker.worker.pause();
    const requestId = randomUUID();
    const submit = (key = requestId, instruction = "Retry me", auth = headers) => app.inject({
      method: "POST", url: `/sessions/${id}/runs`, headers: auth, payload: { instruction, requestId: key },
    });
    const [a, b] = await Promise.all([submit(), submit()]);
    assert.equal(a.statusCode, 202, a.body);
    assert.equal(b.statusCode, 202, b.body);
    const original = a.json().run_id;
    assert.equal(b.json().run_id, original);
    assert.equal((await submit(requestId, "Retry me", otherHeaders)).statusCode, 404);
    await repository.requestCancel(original, owner);
    assert.equal((await submit()).json().run_id, original);
    assert.equal((await submit(requestId, "Different")).statusCode, 409);
    assert.equal((await pool.query("SELECT 1 FROM runs r JOIN run_outbox o ON o.run_id=r.id WHERE r.session_id=$1 AND r.request_id=$2", [id, requestId])).rowCount, 1);
    const repeat = await submit(randomUUID());
    assert.equal(repeat.statusCode, 202, repeat.body);
    assert.notEqual(repeat.json().run_id, original);
    await repository.requestCancel(repeat.json().run_id, owner);
    const held = await PostgresSessionStore.open(repository, objects, id, owner);
    await assert.rejects(PostgresSessionStore.open(repository, objects, id, owner), /already in use/);
    await held.close();
    const first = randomUUID(), second = randomUUID();
    await pool.query("INSERT INTO runs(id,session_id,instruction,status) VALUES($1,$2,'first','queued')", [first, id]);
    await assert.rejects(pool.query("INSERT INTO runs(id,session_id,instruction,status) VALUES($1,$2,'second','running')", [second, id]), (error: unknown) => (error as { code: string }).code === "23505");
    await pool.query("UPDATE runs SET status='cancelled',ended_at=now() WHERE id=$1", [first]);
    const interrupted = randomUUID();
    await pool.query("INSERT INTO runs(id,session_id,instruction,status) VALUES($1,$2,'interrupted instruction','queued')", [interrupted, id]);
    const beforeRecovery = requests.length;
    await worker.reconcile();
    assert.equal((await repository.run(interrupted, owner)).status, "queued");
    assert.equal(requests.length, beforeRecovery, "startup recovery must not call the model");
    await repository.requestCancel(interrupted, owner);
    worker.worker.resume();
    // A failed object upload must not advance the durable checkpoint reference.
    class FailingStorage extends ObjectStorage { override async putFile() { throw new Error("simulated S3 outage"); } }
    const failingObjects = new FailingStorage(options);
    const broken = await PostgresSessionStore.open(repository, failingObjects, id, owner);
    const checkpoint = broken.state.checkpoint!.id;
    await assert.rejects(broken.commit([{ head: randomUUID(), entry: "new history" }], "failure", async path => testArchive(path, "partial archive")), /simulated S3 outage/);
    assert.equal((await repository.session(id, owner)).checkpoint_id, checkpoint);
    await broken.close(); failingObjects.close();
    const disconnected = await PostgresSessionStore.open(repository, objects, id, owner);
    await assert.rejects(disconnected.client.query("SELECT pg_terminate_backend(pg_backend_pid())"));
    await assert.rejects(disconnected.save());
    await disconnected.close();
    // Cancellation issued to another API instance reaches the runner through PostgreSQL.
    responses.push((res) => reply(res, { name: "exec_command", args: { cmd: "echo cancellation-ready; sleep 30" } }));
    const pending = await app.inject({ method: "POST", url: `/sessions/${id}/runs`, headers, payload: { instruction: "Run the waiting command." } });
    assert.equal(pending.statusCode, 202, pending.body);
    const pendingId = pending.json().run_id as string;
    const deadline = Date.now() + 15000;
    let ready = false;
    while (!ready && Date.now() < deadline) {
      ready = (await app.inject({ url: `/runs/${pendingId}/events`, headers })).body.includes("cancellation-ready");
      if (!ready) await delay(50);
    }
    assert.ok(ready, "waiting tool never started");
    assert.equal((await app.inject({ method: "DELETE", url: `/sessions/${id}`, headers })).statusCode, 409);
    const secondApi = createApp(new SessionService(repository, objects, config, new Map([["fixture", workspace]])), identities);
    try { assert.equal((await secondApi.inject({ method: "POST", url: `/runs/${pendingId}/cancel`, headers })).statusCode, 202); }
    finally { await secondApi.close(); }
    await waitForRun(pendingId);
    assert.equal((await app.inject({ url: `/runs/${pendingId}`, headers })).json().status, "cancelled");
    const list = `/sessions/${id}/checkpoints`;
    assert.equal((await app.inject({ url: list, headers: otherHeaders })).statusCode, 404);
    const versions = (await app.inject({ url: list, headers })).json();
    const initial = created.json().checkpoint_id, latest = (await repository.session(id, owner)).checkpoint_id;
    assert.ok(versions.some((v: { id: string }) => v.id === initial));
    assert.ok(!JSON.stringify(versions).includes("workspace_key"));
    const restore = (target: string, expected: string, auth = headers) => app.inject({
      method: "POST", url: `/sessions/${id}/restore`, headers: auth, payload: { target, expected },
    });
    assert.equal((await restore(initial, latest, otherHeaders)).statusCode, 404);
    assert.equal((await restore(randomUUID(), latest)).statusCode, 404);
    assert.equal((await restore(initial, latest)).statusCode, 204);
    assert.equal((await restore(initial, latest)).statusCode, 409);
    assert.deepEqual((await app.inject({ url: `/sessions/${id}/history`, headers })).json(), []);
    responses.push(res => reply(res, undefined, "Fresh branch."));
    const fork = await submit(randomUUID(), "Continue from the original import.");
    assert.equal(fork.statusCode, 202, fork.body);
    await waitForRun(fork.json().run_id);
    const branched = (await repository.session(id, owner)).checkpoint_id;
    assert.notEqual(branched, initial);
    const forkedHistory = (await app.inject({ url: `/sessions/${id}/history`, headers })).body;
    assert.match(forkedHistory, /Fresh branch/);
    assert.doesNotMatch(forkedHistory, /orchid-api-93/);
    assert.equal((await restore(latest, branched)).statusCode, 204);
    assert.match((await app.inject({ url: `/sessions/${id}/history`, headers })).body, /orchid-api-93/);
    // All 101 rows share a timestamp. Inserting another run between reads must not shift the boundary.
    await pool.query(`INSERT INTO runs(id,session_id,instruction,status)
      SELECT gen_random_uuid(),$1,'page ' || i,'completed' FROM generate_series(1,101) i`, [id]);
    const url = `/sessions/${id}/runs`;
    const recent = (await app.inject({ url, headers })).json();
    assert.equal(recent.length, 100);
    await pool.query("INSERT INTO runs(id,session_id,instruction,status) VALUES(gen_random_uuid(),$1,'newer','completed')", [id]);
    const olderUrl = `${url}?before=${recent[0].id}&limit=1`;
    const older = (await app.inject({ url: olderUrl, headers })).json();
    assert.equal(older.length, 1);
    assert.equal(new Set([...older, ...recent].map(r => r.instruction)).size, 101);
    assert.match(older[0].instruction, /^page /);
    assert.equal((await app.inject({ url: olderUrl, headers: otherHeaders })).statusCode, 404);
    assert.equal((await app.inject({ url: url + "?limit=101", headers })).statusCode, 400);
    const renamed = await app.inject({ method: "PATCH", url: `/sessions/${id}`, headers, payload: { title: "Renamed" } });
    assert.equal(renamed.json().title, "Renamed");
    assert.equal((await app.inject({ method: "DELETE", url: `/sessions/${id}`, headers: otherHeaders })).statusCode, 404);
    const removeSession = objects.removeSession.bind(objects);
    objects.removeSession = async () => { throw new Error("storage unavailable"); };
    const deleted = await app.inject({ method: "DELETE", url: `/sessions/${id}`, headers });
    assert.equal(deleted.statusCode, 202, deleted.body);
    assert.equal((await app.inject({ url: `/sessions/${id}`, headers })).statusCode, 404);
    assert.ok((await pool.query("SELECT 1 FROM stored_objects WHERE session_id=$1", [id])).rowCount);
    objects.removeSession = removeSession;
    await cleanStorage(repository, objects, message => assert.fail(message));
    assert.ok((await repository.session(id, owner, true)).cleanup_completed_at);
    assert.equal((await pool.query("SELECT 1 FROM session_entries WHERE session_id=$1", [id])).rowCount, 0);
    assert.equal((await objects.inventorySession(id)).length, 0);
    assert.equal((await pool.query("SELECT 1 FROM stored_objects WHERE session_id=$1", [id])).rowCount, 0);
    assert.equal((await app.inject({ method: "DELETE", url: `/sessions/${id}`, headers })).statusCode, 204);
    assert.equal((await app.inject({ url: `/sessions/${id}`, headers })).statusCode, 404);
    assert.equal((await objects.client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: `sessions/${id}/` }))).KeyCount, 0);
  } finally {
    await app.close();
    await worker.close();
    await pool.query("UPDATE sandbox_cache SET idle_since=now()-interval '8 days'");
    await sweepSandboxes(pool, settings.executionHost);
    const { Queue } = await import("bullmq");
    const cleanup = new Queue("runs", { prefix: settings.prefix, connection: { host: "127.0.0.1", port: 16379 } });
    await cleanup.obliterate({ force: true }); await cleanup.close();
    for (const id of sessionIds) await objects.removeSession(id);
    await objects.client.send(new DeleteBucketCommand({ Bucket: bucket })).catch(() => {}); objects.close();
    const stopped = new Promise<void>((accept) => modelServer.close(() => accept())); modelServer.closeAllConnections(); await stopped;
    await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end();
    await rm(root, { recursive: true, force: true });
  }
});
