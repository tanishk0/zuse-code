// Verifies real Pi/gateway streaming across idle intervals, stalled streams, hard deadlines and explicit cancellation without provider calls.
import { localTools } from "./support/local-tools.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createMinimalAgent } from "../src/agent.js";
import type { AgentEvent } from "../src/events.js";
import { modelGateway } from "../src/quotas/gateway.js";
import type { Budgets } from "../src/quotas/budgets.js";

function chunk(
  response: ServerResponse,
  text: string,
  finish: "stop" | "length" | null = null,
) {
  response.write(
    `data: ${JSON.stringify({ id: "stream-test", model: "test", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } } : {}) })}\n\n`,
  );
  if (finish) response.end("data: [DONE]\n\n");
}
async function fixture(
  reply: (response: ServerResponse) => void,
  limits = { requestIdleTimeoutMs: 200, requestTimeoutMs: 3000 },
) {
  const timers = new Set<ReturnType<typeof setInterval>>();
  const charges: Array<number | undefined> = [];
  const server = createServer(async (request, response) => {
    for await (const _ of request) {
      /* Drain the body. */
    }
    reply(response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const workspace = await mkdtemp(join(tmpdir(), "zuse-gateway-"));
  const config = {
    apiKey: "test-upstream-secret",
    model: "test",
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    contextWindow: 32768,
    maxTokens: 4096,
    timeoutMs: 8000,
  };
  const budgets = {
    limits,
    async reserve() {
      return "reservation";
    },
    async renew() { return true; },
    async settle(_id: string, reported?: number) {
      charges.push(reported);
    },
  } as unknown as Budgets;
  const agent = await createMinimalAgent(
    config,
    workspace,
    localTools(workspace),
    undefined,
    modelGateway(budgets, config, "run", "fence", text => events.push({ type: "model.retry", text })),
  );
  const events: AgentEvent[] = [];
  return {
    agent,
    charges,
    events,
    timers,
    run(signal?: AbortSignal) {
      return agent.prompt(
        "Work on the task.",
        (event) => events.push(event),
        signal,
      );
    },
    async close() {
      for (const timer of timers) clearInterval(timer);
      agent.dispose();
      const closed = new Promise<void>((resolve) =>
        server.close(() => resolve()),
      );
      server.closeAllConnections();
      await closed;
      await rm(workspace, { recursive: true, force: true });
    },
  };
}
test(
  "raw SSE heartbeats keep a long request alive even without assistant text events",
  { timeout: 15000 },
  async () => {
    let response: ServerResponse | undefined;
    const h = await fixture((res) => {
      response = res;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": ready\n\n");
    });
    let beats = 0;
    const timer = setInterval(() => {
      if (response && !response.destroyed) {
        response.write(": heartbeat\n\n");
        if (++beats === 10) chunk(response, "Work finished.", "stop");
      }
    }, 60);
    h.timers.add(timer);
    try {
      assert.equal(await h.run(), "completed", JSON.stringify(h.events));
      assert.deepEqual(h.charges, [120]);
      assert.ok(beats >= 10);
    } finally {
      await h.close();
    }
  },
);
test(
  "a provider silent before headers times out instead of completing",
  { timeout: 15000 },
  async () => {
    const h = await fixture(() => {});
    try {
      assert.equal(await h.run(), "timed_out");
      assert.match(JSON.stringify(h.events.at(-1)), /inactivity/);
      assert.deepEqual(h.charges, [undefined, undefined, undefined]);
    } finally {
      await h.close();
    }
  },
);
test(
  "a partial planning response followed by silence is not marked completed",
  { timeout: 15000 },
  async () => {
    const h = await fixture((res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      chunk(res, "I will build the Kanban board.");
    });
    try {
      assert.equal(await h.run(), "timed_out");
      assert.match(JSON.stringify(h.events), /Kanban/);
      assert.deepEqual(h.charges, [undefined]);
      assert.match(JSON.stringify(h.events.at(-1)), /inactivity/);
    } finally {
      await h.close();
    }
  },
);
test(
  "continuous streaming ignores legacy request caps until the user stops it",
  { timeout: 15000 },
  async () => {
    let response: ServerResponse | undefined;
    const controller = new AbortController();
    let beats = 0;
    const h = await fixture(
      (res) => {
        response = res;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(": ready\n\n");
      },
      { requestIdleTimeoutMs: 250, requestTimeoutMs: 700 },
    );
    const timer = setInterval(() => {
      if (response && !response.destroyed) { response.write(": heartbeat\n\n"); if (++beats >= 22) controller.abort(); }
    }, 50);
    h.timers.add(timer);
    try {
      assert.equal(await h.run(controller.signal), "cancelled");
      assert.ok(beats >= 22);
    } finally {
      await h.close();
    }
  },
);
test(
  "explicit Stop remains cancelled while a model stream is active",
  { timeout: 15000 },
  async () => {
    const controller = new AbortController();
    const h = await fixture((res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      chunk(res, "Working.");
    });
    const timer = setInterval(() => {
      if (h.events.some((event) => event.type === "assistant.delta"))
        controller.abort();
    }, 20);
    h.timers.add(timer);
    try {
      assert.equal(await h.run(controller.signal), "cancelled");
    } finally {
      await h.close();
    }
  },
);
test(
  "truncated output is reported as failed rather than a completed task",
  { timeout: 15000 },
  async () => {
    const h = await fixture((res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      chunk(res, "Incomplete code", "length");
    });
    try {
      assert.equal(await h.run(), "failed");
      assert.match(JSON.stringify(h.events.at(-1)), /output limit/);
    } finally {
      await h.close();
    }
  },
);

test("provider authentication failures explain how to resume without exposing credentials", { timeout: 15000 }, async () => {
  const h = await fixture((res) => {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Incorrect API key test-upstream-secret" } }));
  });
  try {
    assert.equal(await h.run(), "failed");
    assert.match(JSON.stringify(h.events.at(-1)), /Update ZUSE_API_KEY/);
    assert.deepEqual(h.charges, [0]);
    assert.ok(!JSON.stringify(h.events).includes("test-upstream-secret"));
  } finally { await h.close(); }
});

test("HTTP 403 problem details release the reservation without retrying or exposing provider data", async () => {
  const h = await fixture(res => {
    res.writeHead(403, { "content-type": "application/problem+json" });
    res.end(JSON.stringify({ status: 403, title: "Forbidden", detail: "Authorization failed", trace: "private-provider-data" }));
  });
  try {
    assert.equal(await h.run(), "failed");
    assert.deepEqual(h.charges, [0]);
    assert.match(JSON.stringify(h.events.at(-1)), /HTTP 403.*ZUSE_API_KEY/);
    assert.doesNotMatch(JSON.stringify(h.events), /private-provider-data|model\.retry|uncertain usage/i);
  } finally { await h.close(); }
});

test("an error mentioning 403 without an HTTP authorization rejection keeps uncertain usage", async () => {
  const h = await fixture(res => {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "403" } }));
  });
  try {
    assert.equal(await h.run(), "failed");
    assert.deepEqual(h.charges, [undefined]);
  } finally { await h.close(); }
});

test("throttling and a temporary outage retry only the model call", { timeout: 15000 }, async () => {
  let calls = 0;
  const h = await fixture(res => {
    if (++calls === 1) return res.writeHead(429, { "retry-after": "1" }).end();
    if (calls === 2) return res.writeHead(503).end();
    res.writeHead(200, { "content-type": "text/event-stream" });
    chunk(res, "Recovered", "stop");
  });
  try {
    assert.equal(await h.run(), "completed", JSON.stringify(h.events));
    assert.deepEqual(h.charges, [0, undefined, 120]);
    assert.equal(h.events.filter(e => e.type === "model.retry").length, 2);
    assert.equal(h.events.filter(e => e.type === "assistant.delta").length, 1);
  } finally { await h.close(); }
});

test("a silent request can recover before any model output", { timeout: 10000 }, async () => {
  let calls = 0;
  const h = await fixture(res => {
    if (++calls === 1) return;
    res.writeHead(200, { "content-type": "text/event-stream" });
    chunk(res, "Recovered", "stop");
  });
  try {
    assert.equal(await h.run(), "completed");
    assert.deepEqual(h.charges, [undefined, 120]);
    assert.equal(calls, 2);
  } finally { await h.close(); }
});

test("Stop interrupts a provider cooldown", { timeout: 5000 }, async () => {
  const stop = new AbortController();
  const h = await fixture(res => res.writeHead(429, { "retry-after": "60" }).end());
  const timer = setInterval(() => {
    if (h.events.some(e => e.type === "model.retry")) stop.abort();
  }, 20);
  try {
    assert.equal(await h.run(stop.signal), "cancelled");
    assert.deepEqual(h.charges, [0]);
  } finally { clearInterval(timer); await h.close(); }
});
