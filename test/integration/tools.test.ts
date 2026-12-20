// Exercises real Pi tool batching, durable questions, owner-scoped answers and trusted web tools with PostgreSQL/S3/Redis/Docker.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { DeleteBucketCommand } from "@aws-sdk/client-s3";
import { database, migrate } from "../../src/db/database.js";
import { Repository } from "../../src/db/repository.js";
import { ObjectStorage } from "../../src/storage/s3.js";
import { SessionService } from "../../src/api/service.js";
import { createApp } from "../../src/api/app.js";
import { sweepSandboxes } from "../../src/sandbox/cache.js";
import { AgentWorker } from "../../src/jobs/worker.js";
import type { GitHubRepositories } from "../../src/github/repositories.js";
import { reviewFixture } from "../support/review-fixture.js";
import { jobSettings } from "../../src/jobs/config.js";
import { RunQueue } from "../../src/jobs/queue.js";
import { PostgresSessionStore } from "../../src/sessions/postgres-store.js";
import { DockerSandbox } from "../../src/sandbox/docker.js";
import { dockerCommand } from "../../src/sandbox/process.js";
import { WebService } from "../../src/web/service.js";
import { webSettings } from "../../src/web/config.js";
import { SafeHttp } from "../../src/web/http.js";
import { admitPackage, admitWeb } from "../../src/web/admission.js";

function reply(response: ServerResponse, tools: Array<{ name: string; args: object }> = [], text = "Complete.", finish = "stop") {
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end(`data: ${JSON.stringify({ id: "tools-response", model: "test", choices: [{ index: 0, delta: { role: "assistant",
    ...(tools.length ? { tool_calls: tools.map((tool, index) => ({ index, id: `tool-${randomUUID()}`, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.args) } })) } : { content: text }) }, finish_reason: tools.length ? "tool_calls" : finish }],
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })}\n\ndata: [DONE]\n\n`);
}
async function harness(web?: WebService, fixture?: Awaited<ReturnType<typeof reviewFixture>>) {
  const access: Pick<GitHubRepositories, "recheck" | "select"> = {
    recheck: async () => {},
    select: async () => ({ source: { kind: "github", repoId: 1, fullName: "fixture/test", private: false,
      installationId: null, baseBranch: "main", baseSha: fixture!.baseSha }, token: undefined }),
  };
  const github = fixture ? access as GitHubRepositories : undefined;
  const url = new URL("postgresql://zuse:zuse-local-development@127.0.0.1:54329/zuse"), schema = `tools_${randomUUID().replaceAll("-", "")}`;
  const admin = database(url.href); await admin.query(`CREATE SCHEMA ${schema}`); url.searchParams.set("options", `-c search_path=${schema}`);
  const pool = database(url.href); await migrate(pool);
  const repository = new Repository(pool), owner = randomUUID(), other = randomUUID(); await repository.user(owner); await repository.user(other);
  const root = await mkdtemp(join(tmpdir(), "zuse-tools-test-")), workspace = join(root, "fixture"); await mkdir(workspace); await writeFile(join(workspace, "README.md"), "fixture");
  const storage = { endpoint: "http://127.0.0.1:9000", bucket: `zuse-tools-${randomUUID()}`, region: "us-east-1", accessKeyId: "zuse-local", secretAccessKey: "zuse-local-development", forcePathStyle: true };
  const objects = new ObjectStorage(storage); await objects.initialize();
  const responses: Array<(response: ServerResponse) => void> = [], requests: any[] = [];
  const server = createServer(async (request, response) => {
    let body = ""; for await (const chunk of request) body += chunk;
    requests.push(JSON.parse(body)); const next = responses.shift(); if (next) next(response); else { response.writeHead(500); response.end("Unexpected model request."); }
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening"); const address = server.address(); assert.ok(address && typeof address !== "string");
  const model = { apiKey: "tools-model-secret", model: "test", baseUrl: `http://127.0.0.1:${address.port}/v1`, contextWindow: 32768, maxTokens: 4096, timeoutMs: 30000 };
  const identities = new Map([["a".repeat(48), owner], ["b".repeat(48), other]]), headers = { authorization: `Bearer ${"a".repeat(48)}` }, otherHeaders = { authorization: `Bearer ${"b".repeat(48)}` };
  const createService = () => new SessionService(repository, objects, model, new Map([["fixture", workspace]]), github,
    fixture ? async (_source, _token, file) => copyFile(fixture.initial, file) : undefined);
  let service = createService(), app = createApp(service, identities);
  const settings = { ...jobSettings({ REDIS_URL: "redis://127.0.0.1:16379" }), prefix: `tools_${randomUUID().replaceAll("-", "")}`, pollMs: 100 };
  const workers: AgentWorker[] = [], sessions: string[] = [];
  return { repository, owner, other, objects, headers, otherHeaders, responses, requests, get app() { return app; }, get service() { return service; },
    async session() {
      const row = fixture ? await service.createRepository(owner, { fullName: "fixture/test" }, "PR draft") : await service.create(owner, "fixture", "Tools task");
      sessions.push(row.id); return row.id as string;
    },
    async worker() { const worker = new AgentWorker(repository, objects, model, settings, () => {}, github, web); workers.push(worker); await worker.start(); return worker; },
    async reopen() { await app.close(); service = createService(); app = createApp(service, identities); },
    async settled(id: string) { for (let i = 0; i < 400; i++) { const run = await repository.run(id, owner); if (!["queued", "running"].includes(run.status)) return run; await delay(100); } throw new Error("Run did not settle."); },
    async inspect(session: string, command: string) {
      const store = await PostgresSessionStore.open(repository, objects, session, owner);
      try { const saved = await store.committed(), sandbox = await DockerSandbox.create(undefined, { archive: saved.archive });
        try { return await dockerCommand(["exec", sandbox.name, "bash", "-c", command]); } finally { await sandbox.dispose(); }
      } finally { await store.close(); }
    },
    async close() {
      await app.close(); for (const worker of workers) await worker.close();
      await pool.query("UPDATE sandbox_cache SET idle_since=now()-interval '8 days'");
      await sweepSandboxes(pool, settings.executionHost);
      const queue = new RunQueue(repository, settings); await queue.queue.obliterate({ force: true }); await queue.close();
      for (const session of sessions) { const runs = await pool.query("SELECT lease_token FROM runs WHERE session_id=$1 AND lease_token IS NOT NULL", [session]);
        for (const run of runs.rows) await DockerSandbox.removeSessionContainer(session, run.lease_token);
        await objects.removeSession(session);
      }
      await objects.client.send(new DeleteBucketCommand({ Bucket: storage.bucket })); objects.close();
      await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
      await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); await rm(root, { recursive: true, force: true });
    },
  };
}

test("context shares only project notes from active same-owner checkpoints", { timeout: 110000 }, async () => {
  const h = await harness();
  try {
    const first = await h.session(), second = await h.session();
    const original = (await h.repository.session(first, h.owner)).checkpoint_id;
    await h.worker();
    h.responses.push(res => reply(res, [{ name: "updateTask", args: {
      constraints: "private-task-721", remember: { topic: "conventions", note: "use-test-script-721" },
    } }]), res => reply(res));
    const run = await h.settled(await h.service.start(h.owner, first, "Record conventions"));
    assert.equal(run.status, "completed", run.error);
    assert.match(JSON.stringify(h.requests[1]), /private-task-721/);
    h.responses.push(res => reply(res));
    const next = await h.settled(await h.service.start(h.owner, second, "Inspect conventions"));
    assert.equal(next.status, "completed", next.error);
    assert.match(JSON.stringify(h.requests[2]), /use-test-script-721/);
    assert.doesNotMatch(JSON.stringify(h.requests[2]), /private-task-721/);
    const store = await PostgresSessionStore.open(h.repository, h.objects, second, h.owner);
    try {
      await store.client.query("UPDATE sessions SET workspace_ref='another' WHERE id=$1", [first]);
      assert.deepEqual(await store.projectNotes(), {});
      await store.client.query("UPDATE sessions SET workspace_ref='fixture',owner_id=$2 WHERE id=$1", [first, h.other]);
      assert.deepEqual(await store.projectNotes(), {});
      await store.client.query("UPDATE sessions SET owner_id=$2,checkpoint_id=$3 WHERE id=$1", [first, h.owner, original]);
      assert.deepEqual(await store.projectNotes(), {});
    } finally { await store.close(); }
  } finally { await h.close(); }
});

test("a requested PR draft follows the reviewed checkpoint and cannot publish", { timeout: 110000 }, async () => {
  const fixture = await reviewFixture();
  const h = await harness(undefined, fixture);
  try {
    const id = await h.session();
    await h.worker();
    const draft = { title: "Document setup", body: "Adds a setup guide." };
    h.responses.push(res => reply(res, [
      { name: "write", args: { path: "setup.md", content: "Hello" } },
      { name: "preparePullRequest", args: draft },
    ]), res => reply(res));
    const first = await h.settled(await h.service.start(h.owner, id, "Add setup and prepare a PR."));
    assert.equal(first.status, "completed", first.error);
    assert.deepEqual((await h.service.reviews.create(h.owner, id)).draft, draft);
    assert.deepEqual(await h.service.publishing.list(h.owner, id), []);
    h.responses.push(res => reply(res));
    await h.settled(await h.service.start(h.owner, id, "Explain the guide."));
    assert.equal((await h.service.reviews.create(h.owner, id)).draft, undefined);
    const push = { ...draft, push: true };
    h.responses.push(res => reply(res, [{ name: "preparePullRequest", args: push }]), res => reply(res));
    await h.settled(await h.service.start(h.owner, id, "Prepare a direct push to the base branch."));
    assert.deepEqual((await h.service.reviews.create(h.owner, id)).draft, push);
    assert.deepEqual(await h.service.publishing.list(h.owner, id), []);
  } finally { await h.close(); await fixture.close(); }
});

test("pre-edit rollback includes earlier shell changes and a warm read needs no workspace download", { timeout: 100000 }, async () => {
  const h = await harness();
  try {
    const id = await h.session();
    await h.worker();
    const run = async (instruction: string) => {
      const row = await h.settled(await h.service.start(h.owner, id, instruction));
      assert.equal(row.status, "completed", row.error);
    };
    h.responses.push(
      res => reply(res, [{ name: "write", args: { path: "note", content: "first" } }]),
      res => reply(res, [{ name: "exec_command", args: { cmd: "echo earlier > proof" } }]),
      res => reply(res, [{ name: "edit", args: { path: "note", edits: [{ oldText: "first", newText: "second" }] } }]),
      res => reply(res));
    await run("Make two changes.");
    const versions = (await h.repository.pool.query("SELECT * FROM checkpoints WHERE session_id=$1 ORDER BY created_at", [id])).rows;
    assert.deepEqual(versions.map(row => row.reason), ["initial workspace import", "before write", "before edit", "run completed"]);
    assert.equal(versions[1].workspace_key, null);
    const download = h.objects.download.bind(h.objects);
    let downloads = 0;
    h.objects.download = (...args) => { downloads++; return download(...args); };
    h.responses.push(res => reply(res, [{ name: "read", args: { path: "note" } }]), res => reply(res));
    await run("Read note.");
    assert.equal(downloads, 0);
    assert.match(JSON.stringify(h.requests.at(-1).messages.at(-1)), /second/);
    const latest = (await h.repository.session(id, h.owner)).checkpoint_id;
    await h.service.restore(h.owner, id, versions[2].id, latest);
    assert.ok(downloads > 0);
    assert.equal(await h.inspect(id, "cat note proof"), "firstearlier\n");
    h.responses.push(res => reply(res, [{ name: "read", args: { path: "note" } }]), res => reply(res));
    await run("Check the restored file.");
    assert.match(JSON.stringify(h.requests.at(-1).messages.at(-1)), /first/);
  } finally { await h.close(); }
});

test("a model output limit saves pending changes before the next instruction", { timeout: 60000 }, async () => {
  const h = await harness();
  try {
    const id = await h.session();
    await h.worker();
    h.responses.push(res => reply(res, [{ name: "write", args: { path: "note", content: "saved before limit" } }]),
      res => reply(res, [], "Partial answer", "length"));
    const failed = await h.settled(await h.service.start(h.owner, id, "Write a note."));
    assert.equal(failed.status, "failed");
    assert.match(failed.error, /output limit/i);
    h.responses.push(res => reply(res, [{ name: "read", args: { path: "note" } }]), res => reply(res));
    assert.equal((await h.settled(await h.service.start(h.owner, id, "Continue."))).status, "completed");
    assert.match(JSON.stringify(h.requests.at(-1).messages.at(-1)), /saved before limit/);
  } finally { await h.close(); }
});

test("delegate runs five independent readers concurrently, isolates failure and enforces the run cap", { timeout: 90000 }, async t => {
  const h = await harness();
  for (const [key, value] of Object.entries({ ZUSE_PROVIDER_CONCURRENCY: "5", ZUSE_HOURLY_TOKENS: "400000", ZUSE_MAX_SUBAGENTS: "5" })) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  try {
    const session = await h.session();
    const tasks = ["Inspect imports", "Find docs", "Check tests", "Locate config", "Trace routes"];
    const pending: ServerResponse[] = [];
    h.responses.push(res => reply(res, [{ name: "delegate", args: { tasks } }]));
    for (const _ of tasks) h.responses.push(res => {
      pending.push(res);
      if (pending.length === 5) {
        for (const reader of pending.slice(0, 2)) reply(reader, [{ name: "read", args: { path: "README.md" } }]);
        reply(pending[2]!, [], "Found config");
        reply(pending[3]!, [], "Found routes");
        pending[4]!.writeHead(401); pending[4]!.end("Unauthorized");
      }
    });
    h.responses.push(res => reply(res, [], "First report"), res => reply(res, [], "Second report"),
      res => reply(res, [{ name: "delegate", args: { tasks: ["Try another"] } }]), res => reply(res));
    await h.worker();
    const id = await h.service.start(h.owner, session, "Parent-only context");
    const run = await h.settled(id);
    assert.equal(run.status, "completed", run.error);
    assert.equal(h.requests.length, 10);
    assert.match(JSON.stringify(h.requests[0].messages), /fewest investigators/);
    for (const request of h.requests.slice(1, 6)) {
      assert.deepEqual(request.tools.map((tool: any) => tool.function.name).sort(), ["find", "grep", "ls", "read"]);
      const messages = JSON.stringify(request.messages);
      assert.match(messages, /read-only investigator/);
      assert.doesNotMatch(messages, /Parent-only context/);
      assert.equal(tasks.filter(task => messages.includes(task)).length, 1);
    }
    for (const request of h.requests.slice(6, 8)) assert.match(JSON.stringify(request.messages.at(-1)), /fixture/);
    const summary = JSON.stringify(h.requests[8].messages.at(-1));
    for (const result of ["First report", "Second report", "Found config", "Found routes", "Investigation failed"]) assert.ok(summary.includes(result), summary);
    assert.match(JSON.stringify(h.requests[9].messages.at(-1)), /0 investigations remaining/);
    assert.equal((await h.repository.pool.query("SELECT 1 FROM model_requests WHERE run_id=$1 AND finished_at IS NOT NULL", [id])).rowCount, 10);
  } finally { await h.close(); }
});

test("stopping a run cancels its investigator and releases the model reservation", { timeout: 90000 }, async () => {
  const h = await harness();
  try {
    const session = await h.session();
    h.responses.push(res => reply(res, [{ name: "delegate", args: { tasks: ["Find the config"] } }]), () => {});
    await h.worker();
    const id = await h.service.start(h.owner, session, "Investigate");
    for (let i = 0; i < 150 && h.requests.length < 2; i++) await delay(100);
    await h.service.cancel(h.owner, id);
    assert.equal((await h.settled(id)).status, "cancelled");
    assert.equal(h.requests.length, 2);
    assert.equal((await h.repository.pool.query("SELECT 1 FROM model_requests WHERE run_id=$1 AND finished_at IS NULL", [id])).rowCount, 0);
  } finally { await h.close(); }
});

test("uploaded images survive queue restart and checkpoint recovery without duplication", { timeout: 90000 }, async () => {
  const h = await harness();
  try {
    const session = await h.session(), requestId = randomUUID();
    const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const send = (images: string[]) => h.app.inject({ method: "POST", url: `/sessions/${session}/runs`, headers: h.headers,
      payload: { instruction: "Review this image", images, requestId } });
    assert.equal((await send(["data:image/png;base64,YWJj"])).statusCode, 400);
    assert.equal((await send(Array(5).fill(png))).statusCode, 400);
    const first = await send([png]);
    assert.equal(first.statusCode, 202, first.body);
    const id = first.json().run_id;
    await h.reopen();
    h.responses.push(res => reply(res), res => reply(res));
    await h.worker();
    const run = await h.settled(id);
    assert.equal(run.status, "completed", run.error);
    assert.equal((await send([png])).json().run_id, id);
    assert.equal((await send([])).statusCode, 409);
    assert.equal((await h.repository.pool.query("SELECT images FROM run_outbox WHERE run_id=$1", [id])).rows[0].images, null);
    await h.settled(await h.service.start(h.owner, session, "What did I send?"));
    assert.equal(h.requests.length, 2);
    for (const request of h.requests) assert.equal(JSON.stringify(request.messages).split("data:image/png;base64,").length, 2);
  } finally { await h.close(); }
});

test("default Bash keeps its directory, exports and functions across a clarification", { timeout: 90000 }, async () => {
  const h = await harness();
  try {
    const session = await h.session();
    await h.worker();
    h.responses.push(res => reply(res, [
      { name: "exec_command", args: { cmd: 'mkdir sub && cd sub && export LABEL=saved; report() { echo "$LABEL-$1:$PWD"; }' } },
      { name: "askUser", args: { question: "Which color?" } },
    ]));
    const run = await h.service.start(h.owner, session, "Prepare the shell and ask for a color.");
    const paused = await h.settled(run);
    assert.equal(paused.status, "waiting_for_user", paused.error);
    const [question] = await h.service.questions(h.owner, session);
    h.responses.push(res => reply(res, [{ name: "exec_command", args: { cmd: "report blue" } }]), res => reply(res));
    const continued = await h.settled(await h.service.answer(h.owner, question!.id, "blue"));
    assert.equal(continued.status, "completed", continued.error);
    assert.match(JSON.stringify(h.requests.at(-1).messages.at(-1)), /saved-blue:\/workspace\/sub/);
  } finally { await h.close(); }
});

test("askUser checkpoints, skips subsequent tools and continues exactly once after API/worker restart", { timeout: 150000 }, async () => {
  const h = await harness();
  try {
    const session = await h.session();
    h.responses.push((res) => reply(res, [
      { name: "exec_command", args: { cmd: "printf 'once\\n' >> counter.txt" } },
      { name: "askUser", args: { question: "Which color should I use?", options: ["Blue", "Green"] } },
      { name: "exec_command", args: { cmd: "printf BAD > after-question.txt" } },
    ]));
    const run = await h.service.start(h.owner, session, "Save progress and ask me which color to use.");
    const worker = await h.worker();
    const paused = await h.settled(run); assert.equal(paused.status, "waiting_for_user", paused.error);
    assert.equal(h.requests.length, 1); assert.equal(paused.lease_expires_at, null);
    assert.ok((await dockerCommand(["ps", "-q", "--filter", `label=zuse.session=${session}`])).trim());
    assert.equal(await h.inspect(session, "cat counter.txt; test ! -e after-question.txt"), "once\n");
    const questions = (await h.app.inject({ url: `/sessions/${session}/questions`, headers: h.headers })).json();
    assert.equal(questions.length, 1); const question = questions[0].id as string;
    assert.equal(questions[0].status, "pending");
    assert.equal((await h.app.inject({ url: `/sessions/${session}/questions`, headers: h.otherHeaders })).statusCode, 404);
    assert.equal((await h.app.inject({ method: "POST", url: `/questions/${question}/answer`, headers: h.otherHeaders, payload: { answer: "Blue" } })).statusCode, 404);
    assert.equal((await h.app.inject({ method: "POST", url: `/sessions/${session}/runs`, headers: h.headers, payload: { instruction: "Bypass question" } })).statusCode, 409);
    assert.equal((await h.app.inject({ method: "DELETE", url: `/sessions/${session}`, headers: h.headers })).statusCode, 409);
    await worker.close(); await h.reopen();
    assert.equal((await h.app.inject({ url: `/sessions/${session}/questions`, headers: h.headers })).json()[0].id, question);
    const answers = await Promise.all([1, 2].map(() => h.app.inject({ method: "POST", url: `/questions/${question}/answer`, headers: h.headers, payload: { answer: "Blue" } })));
    for (const answer of answers) assert.equal(answer.statusCode, 202, answer.body);
    const continuation = answers[0]!.json().run_id as string; assert.equal(answers[1]!.json().run_id, continuation);
    assert.equal((await h.repository.run(run, h.owner)).status, "continued");
    assert.equal((await h.repository.run(continuation, h.owner)).continuation_of, run);
    assert.equal((await h.app.inject({ method: "POST", url: `/questions/${question}/answer`, headers: h.headers, payload: { answer: "Green" } })).statusCode, 409);
    h.responses.push((res) => reply(res, [{ name: "exec_command", args: { cmd: "cat counter.txt; test ! -e after-question.txt; printf blue > answer.txt" } }]), (res) => reply(res, [], "Used blue."));
    await h.worker(); const completed = await h.settled(continuation); assert.equal(completed.status, "completed", completed.error);
    assert.match(JSON.stringify(h.requests[1].messages), /Which color should I use/); assert.match(JSON.stringify(h.requests[1].messages), /Blue/);
    assert.equal(await h.inspect(session, "cat counter.txt; cat answer.txt; test ! -e after-question.txt"), "once\nblue");
    assert.equal((await h.repository.pool.query("SELECT count(*) FROM events WHERE run_id=$1 AND type='user.question'", [run])).rows[0].count, "1");
    assert.equal((await h.repository.pool.query("SELECT count(*) FROM events WHERE run_id=$1 AND type='user.answered'", [run])).rows[0].count, "1");
    // A waiting question can be cancelled durably, and can never be answered afterward.
    h.responses.push((res) => reply(res, [{ name: "askUser", args: { question: "Continue?" } }]));
    const next = await h.service.start(h.owner, session, "Ask another question."); assert.equal((await h.settled(next)).status, "waiting_for_user");
    const pending = (await h.service.questions(h.owner, session)).find((item) => item.status === "pending")!;
    await h.service.cancel(h.owner, next);
    assert.equal((await h.repository.pool.query("SELECT checkpoint_id FROM sandbox_cache WHERE session_id=$1", [session])).rows[0]?.checkpoint_id ?? null, null);
    assert.equal((await h.repository.run(next, h.owner)).status, "cancelled");
    assert.equal((await h.app.inject({ method: "POST", url: `/questions/${pending.id}/answer`, headers: h.headers, payload: { answer: "Yes" } })).statusCode, 409);
  } finally { await h.close(); }
});

test("a worker sends a real preview screenshot once and keeps image bytes out of storage", { timeout: 90000 }, async () => {
  const h = await harness();
  try {
    const session = await h.session();
    h.responses.push(
      res => reply(res, [{ name: "browser_open", args: { url: "http://127.0.0.1:8080/README.md", command: "python3 -m http.server 8080 --bind 127.0.0.1" } }]),
      res => reply(res, [{ name: "browser_screenshot", args: {} }]),
      res => reply(res, [{ name: "browser_snapshot", args: {} }]),
      res => reply(res, [], "Checked the preview."));
    const run = await h.service.start(h.owner, session, "Verify the preview.");
    await h.worker();
    const result = await h.settled(run);
    assert.equal(result.status, "completed", result.error);
    assert.ok(JSON.stringify(h.requests[2].messages).includes("data:image/jpeg;base64,/9j/"));
    assert.doesNotMatch(JSON.stringify(h.requests[3].messages), /base64,/);
    assert.match(JSON.stringify(h.requests[3].messages), /fixture/);
    const store = await PostgresSessionStore.open(h.repository, h.objects, session, h.owner);
    try { assert.doesNotMatch((await store.committed()).history, /"mimeType":"image\/jpeg"/); }
    finally { await store.close(); }
  } finally { await h.close(); }
});

test("approved HTTPS assets reach the offline workspace without changing existing files", { timeout: 90000 }, async () => {
  const settings = webSettings({ ZUSE_ASSET_HOSTS: "cdn.example" });
  const h = await harness(new WebService(settings, new SafeHttp([], async () => [{ address: "8.8.8.8", family: 4 }],
    async () => ({ status: 200, headers: {}, bytes: Buffer.from([0, 255, 42]), body: "" }))));
  try {
    const session = await h.session();
    for (const file of ["asset.bin", "README.md"]) h.responses.push(res =>
      reply(res, [{ name: "downloadAsset", args: { url: "https://cdn.example/file", file } }]));
    h.responses.push(res => reply(res));
    await h.worker();
    const run = await h.settled(await h.service.start(h.owner, session, "Get the asset."));
    assert.equal(run.status, "completed", run.error);
    assert.equal((await h.inspect(session, "base64 asset.bin; cat README.md")).trim(), "AP8q\nfixture");
  } finally { await h.close(); }
});

test("package downloads stream across the gateway without spending web requests", { timeout: 90000 }, async () => {
  const settings = webSettings({ ZUSE_SANDBOX_HTTPS_HOSTS: "packages.example" });
  const web = new WebService(settings, new SafeHttp([], async () => [{ address: "8.8.8.8", family: 4 }],
    async (_url, _address, _signal, max, send) => {
      assert.equal(max, 250 * 1024 ** 2);
      for (let i = 0; i < 6; i++) await send!(Buffer.alloc(512 * 1024, i), 200);
      return { status: 200, headers: {}, body: "", bytes: Buffer.from("end") };
    }));
  const h = await harness(web);
  try {
    const session = await h.session();
    h.responses.push(res => reply(res, [{ name: "exec_command", args: {
      cmd: "curl -fsS https://packages.example/demo | wc -c > count.txt", yield_time_ms: 30000,
    } }]), res => reply(res));
    await h.worker();
    const id = await h.service.start(h.owner, session, "Check the package download.");
    const run = await h.settled(id);
    assert.equal(run.status, "completed", run.error);
    assert.equal((await h.inspect(session, "cat count.txt")).trim(), "3145731");
    assert.deepEqual((await h.repository.pool.query("SELECT requests,bytes FROM package_usage WHERE run_id=$1", [id])).rows,
      [{ requests: 1, bytes: "3145731" }]);
    assert.equal((await h.repository.pool.query("SELECT * FROM web_requests WHERE run_id=$1", [id])).rowCount, 0);
  } finally { await h.close(); }
});

test("real Pi invokes trusted web tools with metering while its sandbox remains offline", { timeout: 90000 }, async () => {
  let searches = 0, fetches = 0;
  const settings = { ...webSettings({}), blockedHosts: [], searchKey: "brave-test-secret" };
  const web = new WebService(settings, new SafeHttp([], async () => [{ address: "8.8.8.8", family: 4 }], async (_url, address) => {
    fetches++; assert.equal(address.address, "8.8.8.8");
    return { status: 200, headers: { "content-type": "text/html" }, body: "<h1>Official docs</h1><p>Use the documented API.</p><script>hidden-script</script>" };
  }), async (_input, init) => {
    searches++; assert.equal(new Headers(init?.headers).get("X-Subscription-Token"), "brave-test-secret");
    return new Response(JSON.stringify({ web: { results: [{ title: "Docs", url: "https://docs.example.org/api", description: "API documentation" }] } }));
  });
  const h = await harness(web);
  try {
    const session = await h.session();
    h.responses.push((res) => reply(res, [{ name: "webSearch", args: { query: "API documentation" } }]),
      (res) => reply(res, [{ name: "webFetch", args: { url: "https://docs.example.org/api" } }]),
      (res) => reply(res, [], "Read the documentation."));
    const run = await h.service.start(h.owner, session, "Find and read the documentation."); const worker = await h.worker();
    const completed = await h.settled(run); assert.equal(completed.status, "completed", completed.error);
    assert.equal(searches, 1); assert.equal(fetches, 1);
    assert.deepEqual(h.requests[0].tools.map((tool: any) => tool.function.name).filter((name: string) => ["webSearch", "webFetch", "askUser"].includes(name)).sort(), ["askUser", "webFetch", "webSearch"]);
    assert.match(JSON.stringify(h.requests[2].messages), /Official docs/i); assert.doesNotMatch(JSON.stringify(h.requests), /brave-test-secret|hidden-script/);
    assert.equal((await h.repository.pool.query("SELECT count(*) FROM web_requests WHERE run_id=$1", [run])).rows[0].count, "2");
    assert.equal((await h.app.inject({ url: "/usage", headers: h.headers })).json().webRequests.hourly, 2);
    await worker.close();
    // Reservations reject a stale execution token and remain bounded under concurrent workers.
    const queued = await h.service.start(h.owner, session, "Quota fixture");
    await h.repository.pool.query("UPDATE runs SET status='running',lease_token=$2,lease_expires_at=now()+interval '1 minute',deadline_at=now()+interval '1 minute' WHERE id=$1", [queued, "11111111-1111-4111-8111-111111111111"]);
    const limits = { ...settings, perRunRequests: 2 };
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => admitWeb(h.repository.pool, queued, "11111111-1111-4111-8111-111111111111", "search", limits)));
    assert.equal(results.filter((item) => item.status === "fulfilled").length, 2);
    await assert.rejects(admitWeb(h.repository.pool, queued, randomUUID(), "fetch", limits), /live run/);
    const packages = { ...settings, packageRequests: 3, packageRunBytes: 10 };
    const reserve = (bytes?: number) => admitPackage(h.repository.pool, queued, "11111111-1111-4111-8111-111111111111", packages, bytes);
    for (const bytes of [undefined, 5]) {
      const attempts = await Promise.allSettled(Array.from({ length: 6 }, () => reserve(bytes)));
      assert.equal(attempts.filter(a => a.status === "fulfilled").length, bytes ? 2 : 3);
    }
    await assert.rejects(admitPackage(h.repository.pool, queued, randomUUID(), settings), /active/);
    await h.repository.pool.query("UPDATE runs SET status='cancelled',ended_at=now() WHERE id=$1", [queued]);
  } finally { await h.close(); }
});

test("a failed question checkpoint never publishes an answerable question or advances saved files", { timeout: 60000 }, async () => {
  const h = await harness(), putFile = h.objects.putFile.bind(h.objects);
  try {
    const session = await h.session(), initial = (await h.repository.session(session, h.owner)).checkpoint_id;
    h.objects.putFile = async () => { throw new Error("simulated checkpoint upload outage"); };
    h.responses.push((res) => reply(res, [
      { name: "write", args: { path: "uncommitted.txt", content: "must not survive" } },
      { name: "askUser", args: { question: "Use this uncommitted change?" } },
    ]));
    const run = await h.service.start(h.owner, session, "Write and ask."); await h.worker();
    const failed = await h.settled(run); assert.equal(failed.status, "failed");
    const saved = (await h.repository.pool.query("SELECT * FROM checkpoints WHERE id=$1", [(await h.repository.session(session, h.owner)).checkpoint_id])).rows[0];
    assert.equal(saved.reason, "before write");
    assert.equal(saved.parent_id, initial);
    assert.equal(saved.workspace_key, null);
    assert.equal((await h.repository.pool.query("SELECT count(*) FROM events WHERE run_id=$1 AND type='user.question'", [run])).rows[0].count, "0");
    assert.equal((await h.service.questions(h.owner, session)).filter((question) => question.status === "pending").length, 0);
    assert.equal((await dockerCommand(["ps", "-q", "--filter", `label=zuse.session=${session}`])).trim(), "");
  } finally { h.objects.putFile = putFile; await h.close(); }
});
