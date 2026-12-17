// Exercises concurrent quota admission, persistent throttles, fencing and real Pi streaming against isolated PostgreSQL and a fake provider.
import { localTools } from "../support/local-tools.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { PoolClient } from "pg";
import { normalizeContext } from "@earendil-works/pi-ai";
import { database, migrate } from "../../src/db/database.js";
import { Repository } from "../../src/db/repository.js";
import { Budgets } from "../../src/quotas/budgets.js";
import { quotaSettings } from "../../src/quotas/config.js";
import { modelGateway } from "../../src/quotas/gateway.js";
import { createMinimalAgent } from "../../src/agent.js";
import { submitRun, claimRun, finishRun } from "../../src/jobs/runs.js";
import type { PostgresSessionStore } from "../../src/sessions/postgres-store.js";

test("budgets remain atomic across clients, durable across restarts and enforced through Pi", { timeout: 60000 }, async () => {
  const url = new URL("postgresql://zuse:zuse-local-development@127.0.0.1:54329/zuse");
  const admin = database(url.href), schema = `quotas_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`); url.searchParams.set("options", `-c search_path=${schema}`);
  const pool = database(url.href), repository = new Repository(pool);
  const root = await mkdtemp(join(tmpdir(), "zuse-quota-test-"));
  const owner = randomUUID(), other = randomUUID(), fence = randomUUID();
  const model = { model: "test", baseUrl: "http://127.0.0.1:1/v1", contextWindow: 1000, maxTokens: 100, timeoutMs: 1000 };
  const limits = { ...quotaSettings({}), hourlyTokens: 1500, weeklyTokens: 5000, providerConcurrency: 100, providerRpm: 100 };
  let requests = 0;
  let omitUsage = false;
  let rejectProvider = false;
  const server = createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body); requests++;
    assert.equal(req.headers.authorization, "Bearer upstream-only-secret");
    assert.ok((payload.max_tokens ?? payload.max_completion_tokens) > 0 && (payload.max_tokens ?? payload.max_completion_tokens) <= 100);
    assert.equal(payload.model, "test");
    if (rejectProvider) { res.writeHead(429); res.end("upstream-only-secret"); return; }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ id: "quota-response", model: "test", choices: [{ index: 0, delta: { role: "assistant", content: "Gateway verified." }, finish_reason: "stop" }],
      ...(!omitUsage ? { usage: { prompt_tokens: 70, completion_tokens: 10, total_tokens: 80 } } : {}) })}\n\ndata: [DONE]\n\n`);
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert.ok(address && typeof address !== "string");
  let client: PoolClient | undefined;
  const originalCompute = process.env.ZUSE_HOURLY_COMPUTE_MS;
  const originalGlobal = process.env.ZUSE_GLOBAL_SANDBOXES;
  const originalSaved = process.env.ZUSE_SAVED_WORKSPACES;
  try {
    await migrate(pool); await repository.user(owner); await repository.user(other);
    const session = await repository.create(owner, "fixture", "Quota fixture", model);
    const second = await repository.create(owner, "fixture", "Second fixture", model);
    const third = await repository.create(other, "fixture", "Other owner", model);
    await pool.query("UPDATE sessions SET status='ready'");
    const run = randomUUID();
    await pool.query(`INSERT INTO runs(id,session_id,instruction,status,lease_token,lease_expires_at,deadline_at)
      VALUES($1,$2,'quota test','running',$3,now()+interval '5 minutes',now()+interval '5 minutes')`, [run, session.id, fence]);
    const budgets = new Budgets(pool, limits);
    const admissions = await Promise.allSettled(Array.from({ length: 20 }, () => new Budgets(pool, limits).reserve(run, fence, "test", 500)));
    const ids = admissions.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
    assert.equal(ids.length, 3);
    for (const result of admissions) if (result.status === "rejected") assert.equal(result.reason.statusCode, 429);
    assert.equal((await budgets.usage(owner)).tokens.hourly, 1500);
    await budgets.settle(ids[0]!, 80); await budgets.settle(ids[0]!, 1);
    await budgets.settle(ids[1]!); await budgets.settle(ids[2]!, 120);
    assert.equal((await new Budgets(pool, limits).usage(owner)).tokens.hourly, 700);
    assert.equal((await budgets.usage(other)).tokens.hourly, 0);
    // Every admitted request is bounded independently by the weekly allowance.
    await assert.rejects(new Budgets(pool, { ...limits, hourlyTokens: 10000, weeklyTokens: 750 }).reserve(run, fence, "test", 100), /Weekly usage limit reached\. Resets at .*T00:00:00.000Z/);
    await assert.rejects(new Budgets(pool, { ...limits, hourlyTokens: 750, weeklyTokens: 10000 }).reserve(run, fence, "test", 100), /Hourly usage limit reached\. Resets at .*:00:00.000Z/);
    // Outstanding work counts even across a UTC reset; a crashed call settles conservatively after expiry.
    await pool.query("DELETE FROM model_requests");
    const old = await budgets.reserve(run, fence, "test", 1000);
    assert.equal(await budgets.renew(old, run, randomUUID()), false, "A stale worker cannot renew a model reservation.");
    assert.equal(await budgets.renew(old, run, fence), true, "Active streams retain their provider slot through renewable leases.");
    await pool.query("UPDATE model_requests SET created_at=now()-interval '8 days' WHERE id=$1", [old]);
    assert.equal((await budgets.usage(owner)).tokens.hourly, 1000, "a live reservation still counts across resets");
    await pool.query("UPDATE model_requests SET expires_at=now()-interval '1 second' WHERE id=$1", [old]);
    assert.equal(await budgets.renew(old, run, fence), false, "Expired reservations cannot be resurrected.");
    assert.equal((await budgets.usage(owner)).tokens.hourly, 0, "an expired old reservation must not block admission forever");
    await budgets.reserve(run, fence, "test", 1000);
    assert.equal((await pool.query("SELECT accounting,charged_tokens FROM model_requests WHERE id=$1", [old])).rows[0].accounting, "conservative");
    await budgets.settle(old, 1);
    assert.equal((await pool.query("SELECT charged_tokens FROM model_requests WHERE id=$1", [old])).rows[0].charged_tokens, 1000);
    await pool.query("DELETE FROM model_requests");
    const global = new Budgets(pool, { ...limits, providerConcurrency: 2 });
    const slots = await Promise.allSettled(Array.from({ length: 8 }, () => global.reserve(run, fence, "test", 100)));
    assert.equal(slots.filter((result) => result.status === "fulfilled").length, 2);
    await pool.query("DELETE FROM model_requests");
    const throttle = new Budgets(pool, { ...limits, providerRpm: 2 });
    await throttle.settle(await throttle.reserve(run, fence, "test", 100), 10);
    await throttle.settle(await throttle.reserve(run, fence, "test", 100), 10);
    await assert.rejects(new Budgets(pool, { ...limits, providerRpm: 2 }).reserve(run, fence, "test", 100), /provider/);
    await pool.query("UPDATE model_requests SET created_at=now()-interval '61 seconds'");
    await throttle.reserve(run, fence, "test", 100);
    await assert.rejects(budgets.reserve(run, randomUUID(), "test", 100), /live run/);
    await pool.query("UPDATE runs SET cancel_requested=true WHERE id=$1", [run]);
    await assert.rejects(budgets.reserve(run, fence, "test", 100), /live run/);
    await pool.query("UPDATE runs SET cancel_requested=false WHERE id=$1", [run]);
    // A second repository copy cannot bypass a user's active-run quota.
    await assert.rejects(submitRun(repository, owner, second.id, "parallel instruction"), /Active-run/);
    process.env.ZUSE_GLOBAL_SANDBOXES = "1";
    await assert.rejects(repository.create(other, "fixture", "No capacity", model), /capacity/);
    const waiting = await submitRun(repository, other, third.id, "Wait for deployment capacity");
    const held = await pool.connect();
    try {
      const store = { client: held, state: { id: third.id, model }, setFence() {} } as unknown as PostgresSessionStore;
      await assert.rejects(claimRun(store, waiting, randomUUID(), "test", 30000), /capacity/);
      assert.equal((await repository.run(waiting, other)).status, "queued");
      await repository.requestCancel(waiting, other);
    } finally { held.release(); }
    if (originalGlobal === undefined) delete process.env.ZUSE_GLOBAL_SANDBOXES; else process.env.ZUSE_GLOBAL_SANDBOXES = originalGlobal;
    process.env.ZUSE_SAVED_WORKSPACES = "1";
    await assert.rejects(repository.create(owner, "fixture", "Too many workspaces", model), /workspace allowance/);
    if (originalSaved === undefined) delete process.env.ZUSE_SAVED_WORKSPACES; else process.env.ZUSE_SAVED_WORKSPACES = originalSaved;
    client = await pool.connect();
    const storage = new Budgets(pool, { ...limits, storageBytes: 10 });
    await storage.storage(client, session.id, "one", 8);
    await assert.rejects(storage.storage(client, second.id, "two", 3), /storage/);
    assert.equal((await budgets.usage(owner)).storedBytes, 8);
    // Real Pi invokes the gateway hook, and authoritative usage is saved before its final response is exposed.
    await pool.query("DELETE FROM model_requests");
    const config = { ...model, contextWindow: 32768, baseUrl: `http://127.0.0.1:${address.port}/v1`, timeoutMs: 5000, apiKey: "upstream-only-secret" };
    const gatewayBudgets = new Budgets(pool, { ...limits, hourlyTokens: 50000, weeklyTokens: 500000 });
    const agent = await createMinimalAgent({ ...config, apiKey: "gateway-managed" }, root, localTools(root), undefined, modelGateway(gatewayBudgets, config, run, fence));
    try {
      assert.equal(await agent.prompt("Say hello.", () => {}), "completed");
      assert.equal(requests, 1); assert.equal((await budgets.usage(owner)).tokens.hourly, 80);
      omitUsage = true;
      assert.equal(await agent.prompt("Again.", () => {}), "completed");
      assert.equal((await budgets.usage(owner)).tokens.hourly, 32848);
      assert.equal(await agent.prompt("Over quota.", () => {}), "failed"); assert.equal(requests, 2);
      await pool.query("DELETE FROM model_requests"); rejectProvider = true;
      const events: unknown[] = [];
      assert.equal(await agent.prompt("Provider throttled.", (event) => events.push(event)), "failed");
      assert.equal(requests, 5, "An upstream 429 permits two metered retries.");
      assert.equal((await pool.query("SELECT 1 FROM model_requests WHERE finished_at IS NOT NULL AND charged_tokens=0")).rowCount, 3);
      assert.doesNotMatch(JSON.stringify(events), /upstream-only-secret/);
      assert.equal((await budgets.usage(owner)).tokens.hourly, 0);
      await pool.query("DELETE FROM model_requests"); rejectProvider = false;
      const oversized = modelGateway(gatewayBudgets, config, run, fence)({
        id: "test", name: "test", api: "openai-completions", provider: "zuse", baseUrl: config.baseUrl,
        reasoning: false, input: ["text"], contextWindow: config.contextWindow, maxTokens: config.maxTokens,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }, normalizeContext({ messages: [{ role: "user", content: "x".repeat(100000), timestamp: Date.now() }] }));
      assert.equal((await oversized.result()).stopReason, "error");
      assert.equal(requests, 5, "Oversized context must fail before reaching the upstream provider.");
      assert.equal((await budgets.usage(owner)).tokens.hourly, 0);
    } finally { agent.dispose(); }
    // Concurrency remains enforced, but historical compute usage and old environment caps cannot reject work.
    await pool.query("UPDATE runs SET status='completed',ended_at=now() WHERE id=$1", [run]);
    await pool.query("DELETE FROM model_requests");
    const attempts = await Promise.allSettled([session.id, second.id].map((id) => submitRun(repository, owner, id, "Concurrent admission")));
    assert.equal(attempts.filter((result) => result.status === "fulfilled").length, 1);
    for (const result of attempts) if (result.status === "fulfilled") await repository.requestCancel(result.value, owner);
    process.env.ZUSE_HOURLY_COMPUTE_MS = "1500";
    const queued = await submitRun(repository, owner, second.id, "first metered run");
    const store = { client, state: { id: second.id, model }, setFence() {} } as unknown as PostgresSessionStore;
    const claimed = await claimRun(store, queued, randomUUID(), "test", 30000);
    assert.equal(claimed?.compute_ms, 0);
    assert.equal(claimed?.deadline_at, null);
    assert.equal(await budgets.renew(old, run, fence), false, "An already settled request cannot be renewed.");
    await pool.query("UPDATE runs SET started_at=now()-interval '1 second' WHERE id=$1", [queued]);
    assert.equal(await finishRun(repository, queued, claimed!.lease_token, "completed"), true);
    const denied = await submitRun(repository, owner, second.id, "exhaust compute");
    const allowed = await claimRun(store, denied, randomUUID(), "test", 30000);
    assert.ok(allowed);
    assert.equal((await repository.run(denied, owner)).status, "running");
    assert.equal(await finishRun(repository, denied, allowed.lease_token, "completed"), true);
    const usage = await budgets.usage(owner);
    assert.ok(new Date(usage.resets.hourly) > new Date());
  } finally {
    if (originalCompute === undefined) delete process.env.ZUSE_HOURLY_COMPUTE_MS; else process.env.ZUSE_HOURLY_COMPUTE_MS = originalCompute;
    if (originalGlobal === undefined) delete process.env.ZUSE_GLOBAL_SANDBOXES; else process.env.ZUSE_GLOBAL_SANDBOXES = originalGlobal;
    if (originalSaved === undefined) delete process.env.ZUSE_SAVED_WORKSPACES; else process.env.ZUSE_SAVED_WORKSPACES = originalSaved;
    client?.release();
    await new Promise<void>((accept) => { server.close(() => accept()); server.closeAllConnections(); });
    await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); await rm(root, { recursive: true, force: true });
  }
});
