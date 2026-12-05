// Verifies real HTTP SSE replay/authorization, shutdown cleanup and unauthenticated frontend entry points without model calls.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/api/app.js";
import type { SessionService } from "../src/api/service.js";
import { HttpError } from "../src/db/repository.js";
import { serveFrontend } from "../src/api/frontend.js";
const id = "11111111-2222-4333-8444-555555555555";
test("SSE resumes persisted IDs, retains JSON compatibility and rejects unauthorized streams", async () => {
  let running = false;
  const records = [
    { sequence: "8", type: "assistant.delta", payload: { text: "saved" } },
    { sequence: "9", type: "run.finished", payload: { status: "completed" } },
  ];
  const service = {
    repository: {
      async run(_id: string, owner: string) {
        if (owner !== "owner") throw new HttpError(404, "Run not found.");
        return { status: running ? "running" : "completed" };
      },
      async events(_id: string, _owner: string, after: number) {
        return records.filter((e) => Number(e.sequence) > after);
      },
    },
    async close() {},
  } as unknown as SessionService;
  const app = createApp(
    service,
    new Map([
      ["token", "owner"],
      ["other", "other"],
    ]),
  );
  await serveFrontend(app);
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  try {
    assert.equal(
      (
        await fetch(`${origin}/runs/${id}/events`, {
          headers: { accept: "text/event-stream" },
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await fetch(`${origin}/runs/${id}/events`, {
          headers: {
            accept: "text/event-stream",
            authorization: "Bearer other",
          },
        })
      ).status,
      404,
    );
    const replay = await fetch(`${origin}/runs/${id}/events`, {
      headers: {
        accept: "text/event-stream",
        authorization: "Bearer token",
        "last-event-id": "8",
      },
    });
    assert.match(replay.headers.get("content-type")!, /text\/event-stream/);
    const text = await replay.text();
    assert.match(text, /id: 9/);
    assert.doesNotMatch(text, /id: 8/);
    assert.match(text, /event: end/);
    const invalid = await fetch(`${origin}/runs/${id}/events`, {
      headers: {
        accept: "text/event-stream",
        authorization: "Bearer token",
        "last-event-id": "invalid",
      },
    });
    assert.equal(invalid.status, 400);
    const json = await fetch(`${origin}/runs/${id}/events?after=8`, {
      headers: { authorization: "Bearer token" },
    });
    assert.deepEqual(await json.json(), [records[1]]);
    const entry = await fetch(origin);
    if (entry.status === 200) {
      assert.match(
        entry.headers.get("content-security-policy")!,
        /frame-ancestors 'none'/,
      );
      assert.match(await entry.text(), /id="root"/);
    }
    assert.equal((await fetch(`${origin}/auth/config`)).status, 200);
    running = true;
    const live = await fetch(`${origin}/runs/${id}/events`, {
      headers: { accept: "text/event-stream", authorization: "Bearer token" },
    });
    const reader = live.body!.getReader();
    await reader.read();
    await app.close(); // Active SSE must not prevent shutdown.
    await reader.cancel();
  } finally {
    await app.close();
  }
});
