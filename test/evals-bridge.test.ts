import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Result = { status: string; failureClass?: string; llmCalls: number; httpRetries: number;
  rateLimitResponses: number; inputTokens: number | null; outputTokens: number | null; rateLimitWaitMs: number };

async function bridge(reply: (attempt: number, response: ServerResponse) => void, cancelOnThrottle = false) {
  const directory = await mkdtemp(join(tmpdir(), "zuse-eval-http-"));
  const requests: unknown[] = [];
  const tools: string[] = [];
  const messages: { type: string; message?: string; result?: Result; args?: unknown }[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push(JSON.parse(body));
    reply(requests.length, response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const child = spawn(process.execPath, ["--import", "tsx", "src/evals/bridge.ts"], {
    env: { ...process.env, ZUSE_API_KEY: "fixture-key", ZUSE_MODEL: "fixture",
      ZUSE_BASE_URL: `http://127.0.0.1:${address.port}/v1`, ZUSE_CONTEXT_WINDOW: "32768", ZUSE_MAX_OUTPUT_TOKENS: "256" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buffered = "", stderr = "", cancelled = false;
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    buffered += chunk;
    let end: number;
    while ((end = buffered.indexOf("\n")) >= 0) {
      const message = JSON.parse(buffered.slice(0, end));
      buffered = buffered.slice(end + 1);
      messages.push(message);
      if (message.type === "tool") {
        tools.push(message.name);
        child.stdin.write(JSON.stringify({ id: message.id, result: { content: [{ type: "text", text: "fixture contents" }] } }) + "\n");
      }
      if (cancelOnThrottle && !cancelled && message.type === "provider_status") {
        cancelled = true;
        child.stdin.write('{"type":"cancel"}\n');
      }
    }
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  try {
    child.stdin.write(JSON.stringify({ instruction: "Say ready.", cwd: "/workspace", logs: directory,
      limiter: join(directory, "provider.json"), rpm: 30, trace: true }) + "\n");
    const [code] = await once(child, "close");
    assert.equal(code, 0, stderr);
    const result = messages.find((message) => message.type === "finished")?.result;
    assert.ok(result, stderr);
    return { result, requests, messages, tools };
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, "close");
    }
    server.closeAllConnections();
    await new Promise<void>((accept) => server.close(() => accept()));
    await rm(directory, { recursive: true, force: true });
  }
}

function throttle(response: ServerResponse, retryAfter = "0.05") {
  response.writeHead(429, { "content-type": "application/json", "retry-after": retryAfter });
  response.end(JSON.stringify({ status: 429, title: "Too Many Requests" }));
}

function ready(response: ServerResponse) {
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end("data: " + JSON.stringify({ id: "ready", model: "fixture", choices: [{ index: 0,
    delta: { role: "assistant", content: "Ready." }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }) + "\n\ndata: [DONE]\n\n");
}

test("eval bridge normalizes legacy and JSON-encoded edits before dispatch", { timeout: 30000 }, async () => {
  const change = { oldText: "before", newText: "after" };
  const path = "notes.txt";
  const { messages } = await bridge((attempt, response) => {
    if (attempt > 2) return ready(response);
    const args = attempt === 1 ? { path, ...change } : { path, edits: JSON.stringify([change]) };
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end("data: " + JSON.stringify({ id: "edit", model: "fixture", choices: [{ index: 0,
      delta: { role: "assistant", tool_calls: [{ index: 0, id: "edit-" + attempt, type: "function",
        function: { name: "edit", arguments: JSON.stringify(args) } }] }, finish_reason: "tool_calls" }] }) + "\n\ndata: [DONE]\n\n");
  });
  const normalized = { path, edits: [change] };
  assert.deepEqual(messages.filter(m => m.type === "tool").map(m => m.args), [normalized, normalized]);
});

test("eval bridge retries a rejected request without adding an agent turn", { timeout: 30000 }, async () => {
  const { result, requests, messages, tools } = await bridge((attempt, response) => {
    if (attempt === 2) return throttle(response);
    if (attempt !== 1) return ready(response);
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end("data: " + JSON.stringify({ id: "read", model: "fixture", choices: [{ index: 0,
      delta: { role: "assistant", tool_calls: [{ index: 0, id: "read-once", type: "function",
        function: { name: "read", arguments: '{"path":"notes.txt"}' } }] }, finish_reason: "tool_calls" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }) + "\n\ndata: [DONE]\n\n");
  });
  assert.equal(result.status, "completed");
  const first = requests[0] as { tools: { function: { name: string } }[] };
  assert.deepEqual(first.tools.map(t => t.function.name).sort(),
    ["edit", "exec_command", "find", "grep", "ls", "read", "readOutput", "updateTask", "write", "write_stdin"]);
  assert.equal(result.failureClass, undefined);
  assert.equal(result.llmCalls, 3);
  assert.equal(result.httpRetries, 1);
  assert.equal(result.rateLimitResponses, 1);
  assert.equal(result.inputTokens, 20);
  assert.equal(result.outputTokens, 10);
  assert.ok(result.rateLimitWaitMs >= 40);
  assert.deepEqual(requests[1], requests[2]);
  assert.deepEqual(tools, ["read"]);
  assert.equal(messages.filter(m => m.type === "generation.started").length, 2);
  assert.deepEqual(messages.filter(m => m.type === "generation.ended"), Array(2).fill({
    type: "generation.ended", error: false, usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }
  }));
  assert.equal(messages.filter((message) => message.type === "provider_status").length, 1);
});

test("eval bridge stops after two retries on persistent throttling", { timeout: 30000 }, async () => {
  const { result, requests } = await bridge((_attempt, response) => throttle(response));
  assert.equal(result.status, "failed");
  assert.equal(result.failureClass, "infrastructure");
  assert.equal(requests.length, 3);
  assert.equal(result.httpRetries, 2);
  assert.equal(result.rateLimitResponses, 3);
  assert.equal(result.inputTokens, null);
});

test("eval bridge does not retry authentication failures", { timeout: 30000 }, async () => {
  const { result, requests } = await bridge((_attempt, response) => {
    response.writeHead(401, { "content-type": "application/json" });
    response.end('{"error":{"message":"Invalid key"}}');
  });
  assert.equal(result.status, "failed");
  assert.equal(result.failureClass, "configuration");
  assert.equal(requests.length, 1);
});

test("eval bridge cancellation interrupts provider cooldown", { timeout: 30000 }, async () => {
  const { result, requests } = await bridge((_attempt, response) => throttle(response, "1"), true);
  assert.equal(result.status, "cancelled");
  assert.equal(requests.length, 1);
  assert.equal(result.httpRetries, 0);
});
