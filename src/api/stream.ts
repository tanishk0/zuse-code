// Streams persisted run events in sequence, with bounded connections and replay after reconnect.
import { setTimeout as delay } from "node:timers/promises";
import type { FastifyInstance, FastifyReply } from "fastify";
import { HttpError, type Repository } from "../db/repository.js";

export function runStreams(app: FastifyInstance, repository: Repository) {
  const active = new Map<FastifyReply, string>();
  app.addHook("preClose", async () => {
    for (const reply of active.keys()) reply.raw.end();
  });
  return async (
    reply: FastifyReply,
    owner: string,
    run: string,
    after: string,
  ) => {
    await repository.run(run, owner);
    if ([...active.values()].filter((id) => id === owner).length >= 5)
      throw new HttpError(429, "Too many live connections; close another tab.");
    if (!/^[0-9]{1,15}$/.test(after))
      throw new HttpError(400, "Invalid event cursor.");
    active.set(reply, owner);
    reply.hijack();
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
      "referrer-policy": "no-referrer",
    });
    reply.raw.write(": connected\n\n");
    const deadline = Date.now() + 55000;
    let cursor = Number(after),
      closed = false;
    const abort = new AbortController();
    reply.raw.once("close", () => {
      closed = true;
      abort.abort();
    });
    try {
      while (!closed && Date.now() < deadline) {
        // Rechecking ownership closes streams after session deletion.
        const status = await repository.run(run, owner);
        const events = await repository.events(run, owner, cursor);
        for (const event of events) {
          if (closed) break;
          cursor = Number(event.sequence);
          // Bound buffering for slow/disconnected browsers; the client reconnects from its last consumed ID.
          if (
            !reply.raw.write(
              `id: ${event.sequence}\ndata: ${JSON.stringify(event)}\n\n`,
            )
          ) {
            closed = true;
            break;
          }
        }
        if (events.length === 1000) continue;
        if (!["queued", "running"].includes(status.status)) {
          reply.raw.write("event: end\ndata: {}\n\n");
          break;
        }
        await delay(600, undefined, { signal: abort.signal });
        if (!closed) reply.raw.write(": keepalive\n\n");
      }
    } catch {
      if (!closed) reply.raw.write("event: reconnect\ndata: {}\n\n");
    } finally {
      active.delete(reply);
      reply.raw.end();
    }
  };
}
