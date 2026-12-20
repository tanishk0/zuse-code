// Tests the real Pi loop against a scripted local model server, including tools, follow-ups and cancellation.
import { localTools } from "./support/local-tools.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createMinimalAgent } from "../src/agent.js";
import { loadConfig, type AgentConfig } from "../src/config.js";
import { redact, type AgentEvent } from "../src/events.js";

interface RequestBody { messages: Array<{ role: string; content?: unknown; tool_call_id?: string }> }

function toolDiagnostics(events: AgentEvent[], config: AgentConfig) {
  return events.flatMap((event) => event.type === "tool.completed" && event.isError
    ? [`${event.name}: ${redact(event.text, config.apiKey).slice(-500)}`] : []).join("\n");
}

function respond(response: ServerResponse, text: string, tokens?: number) {
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end(`data: ${JSON.stringify({
    id: "reply", object: "chat.completion.chunk", created: 1, model: "fixture-model",
    ...(tokens && { usage: { prompt_tokens: tokens, completion_tokens: 10, total_tokens: tokens + 10 } }),
    choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: "stop" }],
  })}\n\ndata: [DONE]\n\n`);
}

function callTool(response: ServerResponse, name: string, args: object) {
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end(`data: ${JSON.stringify({
    id: "reply", object: "chat.completion.chunk", created: 1, model: "fixture-model",
    choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{
      index: 0, id: `call-${name}`, type: "function", function: { name, arguments: JSON.stringify(args) },
    }] }, finish_reason: "tool_calls" }],
  })}\n\ndata: [DONE]\n\n`);
}

async function harness(reply: (body: RequestBody, response: ServerResponse) => void, timeoutMs = 10000) {
  const workspace = await mkdtemp(join(tmpdir(), "zuse-phase1-"));
  await cp(resolve("examples/fixture"), workspace, { recursive: true });
  // Make this regression test independent of edits from a user's live demo.
  await writeFile(join(workspace, "sum.mjs"), "export function sum(a, b) { return a - b; }\n");
  const requests: RequestBody[] = [];
  let handlerError: unknown;
  const server = createServer(async (request, response) => {
    try {
      let data = "";
      for await (const chunk of request) data += String(chunk);
      const body = JSON.parse(data) as RequestBody;
      requests.push(body);
      reply(body, response);
    } catch (error) {
      handlerError = error;
      response.writeHead(500).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const config: AgentConfig = {
    apiKey: "test-secret-not-a-provider-key", baseUrl: `http://127.0.0.1:${address.port}/v1`,
    model: "fixture-model", contextWindow: 32768, maxTokens: 4096, timeoutMs,
  };
  const agent = await createMinimalAgent(config, workspace, localTools(workspace));
  return { agent, workspace, requests, config, async close() {
    agent.dispose();
    const closed = new Promise<void>((accept, reject) => server.close((error) => error ? reject(error) : accept()));
    server.closeAllConnections();
    await closed;
    await rm(workspace, { recursive: true, force: true });
    if (handlerError) throw handlerError;
  } };
}

test("Pi compaction retains task state independently of the generated summary", { timeout: 30000 }, async () => {
  let step = 0;
  const h = await harness((body, response) => {
    if (JSON.stringify(body.messages).includes("summarization assistant")) return respond(response, "summary-marker-95");
    if (step++ === 0) return callTool(response, "updateTask", { constraints: "retain-95" });
    respond(response, "Finished.", step === 3 ? 19000 : 50);
  });
  try {
    assert.equal(await h.agent.prompt("Plan a fix", () => {}), "completed");
    assert.equal(await h.agent.prompt("Read this log " + "log ".repeat(6500), () => {}), "completed");
    assert.equal(await h.agent.prompt("Continue", () => {}), "completed");
    const last = JSON.stringify(h.requests.at(-1)?.messages);
    assert.ok(last.includes("summary-marker-95"), "Pi did not compact");
    assert.match(last, /Zuse context snapshot.*retain-95/);
  } finally { await h.close(); }
});

test("init asks for a proposal and sends no dependency procedure for a plain request", async () => {
  const h = await harness((_body, response) => respond(response, "Guide"));
  try {
    assert.equal(await h.agent.prompt("/init", () => {}), "completed");
    const request = JSON.stringify(h.requests[0]?.messages);
    assert.match(request, /propose a concise ZUSE.md/);
    assert.doesNotMatch(request, /legacyPeerDeps/);
  } finally { await h.close(); }
});

test("real Pi loop reads, edits, runs a check, and keeps follow-up context", { timeout: 30000 }, async () => {
  let step = 0;
  const h = await harness((_body, response) => {
    switch (step++) {
      case 0: callTool(response, "read", { path: "sum.mjs" }); break;
      case 1: callTool(response, "edit", { path: "sum.mjs", oldText: "return a - b;", newText: "return a + b;" }); break;
      // Node's parent test-runner marker must not make the nested check silently skip.
      case 2: callTool(response, "bash", { command: "env -u NODE_TEST_CONTEXT node --test --test-reporter=tap sum.test.mjs", timeout: 10 }); break;
      default: respond(response, "The fixture check passed.");
    }
  });
  const events: AgentEvent[] = [];
  try {
    const status = await h.agent.prompt("Fix sum and check it.", (event) => events.push(event));
    assert.equal(status, "completed", JSON.stringify(events));
    assert.match(await readFile(join(h.workspace, "sum.mjs"), "utf8"), /return a \+ b/);
    const completed = events.filter((event) => event.type === "tool.completed");
    assert.deepEqual(completed.map((event) => event.name), ["read", "edit", "bash"]);
    assert.ok(completed.every((event) => !event.isError), toolDiagnostics(events, h.config));
    assert.ok(completed.some((event) => event.name === "bash" && /pass 1/.test(event.text)), JSON.stringify(completed));
    assert.ok(events.some((event) => event.type === "assistant.delta"));
    assert.equal(await h.agent.prompt("What did you change?", () => {}), "completed");
    const last = h.requests.at(-1)!;
    assert.ok(last.messages.some((message) => message.role === "tool"));
    assert.ok(JSON.stringify(last.messages).includes("Fix sum and check it."));
  } finally { await h.close(); }
});

test("provider errors become failed runs and redact the key", { timeout: 15000 }, async () => {
  const h = await harness((_body, response) => {
    response.writeHead(401, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: "Rejected test-secret-not-a-provider-key" } }));
  });
  const events: AgentEvent[] = [];
  try {
    assert.equal(await h.agent.prompt("Hello", (event) => events.push(event)), "failed");
    assert.equal(h.requests.length, 1);
    assert.ok(!JSON.stringify(events).includes(h.config.apiKey));
    assert.equal(events.at(-1)?.type, "run.finished");
  } finally { await h.close(); }
});

test("a repeated tool loop stops before another provider call and follow-ups can still continue", { timeout: 15000 }, async () => {
  let requests = 0;
  const h = await harness((_body, response) => {
    if (++requests <= 3) callTool(response, "bash", { command: "printf identical-error; exit 1" });
    else respond(response, "Changed approach and continued.");
  });
  const events: AgentEvent[] = [];
  try {
    assert.equal(await h.agent.prompt("Inspect the fixture.", (event) => events.push(event)), "failed");
    assert.equal(requests, 3, "the loop must not consume a fourth model request");
    assert.match(toolDiagnostics(events, h.config), /identical-error/);
    assert.match(JSON.stringify(events.at(-1)), /Stopped a tool loop/);
    assert.equal(await h.agent.prompt("Use a different approach.", () => {}), "completed");
    assert.equal(requests, 4);
  } finally { await h.close(); }
});

test("successful repeated reads do not stop a legitimate task", { timeout: 15000 }, async () => {
  let requests = 0;
  const h = await harness((_body, response) => {
    if (++requests <= 6) callTool(response, "read", { path: "sum.mjs" });
    else respond(response, "Finished the requested inspections.");
  });
  const events: AgentEvent[] = [];
  try {
    assert.equal(await h.agent.prompt("Inspect the same file several times.", (event) => events.push(event)), "completed");
    assert.equal(requests, 7);
    const completed = events.filter((event) => event.type === "tool.completed");
    assert.equal(completed.length, 6);
    assert.ok(completed.every((event) => !event.isError), toolDiagnostics(events, h.config));
  } finally { await h.close(); }
});

test("changing install flags cannot bypass the offline dependency loop guard", { timeout: 15000 }, async () => {
  let requests = 0;
  const h = await harness((_body, response) => {
    requests++;
    if (requests > 5) return respond(response, "Unexpected sixth request.");
    if (requests % 2 === 0) callTool(response, "read", { path: "sum.mjs" });
    else callTool(response, "bash", { command: `printf 'ENOTCACHED\\nSandbox capability: networking is disabled.\\nattempt ${requests}\\n'; exit 1` });
  });
  const events: AgentEvent[] = [];
  try {
    const status = await h.agent.prompt("Finish the dependency-dependent task.", (event) => events.push(event));
    assert.equal(requests, 5, `Expected the third offline failure to stop the loop.\n${toolDiagnostics(events, h.config)}`);
    assert.equal(status, "failed");
    assert.match(JSON.stringify(events.at(-1)), /dependency installation attempts require registry access/);
  } finally { await h.close(); }
});

test("cancellation interrupts an active request and rejects overlapping instructions", { timeout: 15000 }, async () => {
  let started!: () => void;
  const requestStarted = new Promise<void>((accept) => { started = accept; });
  const h = await harness(() => { started(); });
  const controller = new AbortController();
  const events: AgentEvent[] = [];
  try {
    const pending = h.agent.prompt("Wait", (event) => events.push(event), controller.signal);
    await Promise.race([requestStarted, pending.then(() => { throw new Error("Run ended before reaching the test endpoint."); })]);
    await assert.rejects(h.agent.prompt("Overlap", () => {}), /already active/);
    controller.abort();
    assert.equal(await pending, "cancelled");
    assert.equal(events.filter((event) => event.type === "run.finished").length, 1);
  } finally { await h.close(); }
});

test("legacy run-duration settings do not interrupt an active model response", { timeout: 15000 }, async () => {
  const h = await harness((_body, response) => { setTimeout(() => respond(response, "Finished after the old deadline."), 250); }, 1);
  try {
    assert.equal(await h.agent.prompt("Wait", () => {}), "completed");
    assert.equal(h.requests.length, 1);
  }
  finally { await h.close(); }
});

test("cancellation propagates to a running Bash tool", { timeout: 15000 }, async () => {
  const h = await harness((_body, response) => {
    if (h.requests.length > 1) return respond(response, "Unexpected request after Bash.");
    callTool(response, "bash", {
      command: `node -e 'console.log("ready:" + process.pid); setTimeout(() => {}, 30000)'`,
      timeout: 10,
    });
  });
  const controller = new AbortController();
  const events: AgentEvent[] = [];
  let pid: number | undefined;
  try {
    const status = await h.agent.prompt("Run the command", (event) => {
      events.push(event);
      if (event.type === "tool.output" && !pid) {
        const ready = /ready:(\d+)\s/.exec(event.text);
        if (ready) {
          pid = Number(ready[1]);
          controller.abort();
        }
      }
    }, controller.signal);
    assert.ok(pid, `Bash child never reported ready.\n${toolDiagnostics(events, h.config)}`);
    assert.equal(status, "cancelled");
    assert.ok(events.some((event) => event.type === "tool.completed" && event.name === "bash" && event.isError));
    assert.equal(h.requests.length, 1);
    // Signal 0 probes existence without sending a signal to the child.
    const alive = () => {
      try { process.kill(pid!, 0); return true; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
        throw error;
      }
    };
    for (let i = 0; i < 40 && alive(); i++) await delay(50);
    assert.equal(alive(), false, "Bash child survived cancellation");
  } finally {
    await h.close();
  }
});

test("pre-cancelled instructions never reach the model", { timeout: 15000 }, async () => {
  const h = await harness((_body, response) => respond(response, "Should not execute"));
  try {
    assert.equal(await h.agent.prompt("Skip", () => {}, AbortSignal.abort()), "cancelled");
    assert.equal(h.requests.length, 0);
  } finally { await h.close(); }
});

test("configuration rejects missing credentials and invalid limits without exposing secrets", () => {
  assert.throws(() => loadConfig({}), /ZUSE_API_KEY/);
  assert.throws(() => loadConfig({ ZUSE_API_KEY: "secret" }), /ZUSE_MODEL/);
  assert.throws(() => loadConfig({ ZUSE_API_KEY: "secret", ZUSE_MODEL: "model", ZUSE_MAX_OUTPUT_TOKENS: "0" }), /positive integer/);
  assert.throws(() => loadConfig({ ZUSE_API_KEY: "secret", ZUSE_MODEL: "model", ZUSE_BASE_URL: "http://public.example/v1" }), /HTTPS/);
});
