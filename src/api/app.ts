// Defines validated, owner-scoped session/run HTTP routes; development bearer identities precede GitHub OAuth.
import { timingSafeEqual } from "node:crypto";
import Fastify, { type FastifyRequest } from "fastify";
import { HttpError } from "../db/repository.js";
import { UUID_PATTERN } from "./config.js";
import { SessionService } from "./service.js";
import { Budgets } from "../quotas/budgets.js";

export function createApp(service: SessionService, identities: ReadonlyMap<string, string>) {
  const app = Fastify({ logger: false, bodyLimit: 65536,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } } });
  const owners = new WeakMap<FastifyRequest, string>();
  const owner = (request: FastifyRequest) => {
    const id = owners.get(request); if (!id) throw new HttpError(401, "Authentication required."); return id;
  };
  const params = { type: "object", required: ["id"], additionalProperties: false,
    properties: { id: { type: "string", pattern: UUID_PATTERN } } };
  app.addHook("onRequest", async (request, reply) => {
    if (request.url === "/healthz" || request.url === "/readyz") return;
    const token = request.headers.authorization?.match(/^Bearer (.+)$/)?.[1] ?? "";
    let user: string | undefined;
    for (const [expected, id] of identities) {
      const a = Buffer.from(token), b = Buffer.from(expected);
      if (a.length === b.length && timingSafeEqual(a, b)) user = id;
    }
    if (!user) return reply.code(401).send({ error: "Authentication required." });
    owners.set(request, user);
  });
  app.setErrorHandler((error, _request, reply) => {
    const known = error as { statusCode?: number; code?: string; validation?: unknown };
    const status = known.validation ? 400 : known.code === "23505" ? 409 : known.statusCode ?? 500;
    const message = error instanceof HttpError ? error.message : status === 400 ? "Invalid request." : status === 409 ? "An active run already exists." : "Request failed. Check service availability.";
    return reply.code(status >= 400 && status < 600 ? status : 500).send({ error: message });
  });
  app.get("/healthz", async () => ({ status: "ok" }));
  app.get("/readyz", async (_request, reply) => {
    try { await service.repository.pool.query("SELECT 1"); await service.objects.ready(); return { status: "ready" }; }
    catch { return reply.code(503).send({ status: "unavailable" }); }
  });
  app.get("/models", async () => [{ id: service.model.model, name: service.model.model }]);
  app.get("/usage", async (request) => new Budgets(service.repository.pool).usage(owner(request)));
  app.get("/workspaces", async () => [...service.workspaces.keys()].map((id) => ({ id })));
  app.post<{ Body: { workspace: string; title?: string } }>("/sessions", { schema: { body: {
    type: "object", required: ["workspace"], additionalProperties: false,
    properties: { workspace: { type: "string", minLength: 1, maxLength: 64 }, title: { type: "string", minLength: 1, maxLength: 200, pattern: "\\S" } },
  } } }, async (request, reply) => reply.code(201).send(await service.create(owner(request), request.body.workspace, request.body.title ?? "New session")));
  app.get("/sessions", async (request) => service.repository.sessions(owner(request)));
  app.get<{ Params: { id: string } }>("/sessions/:id", { schema: { params } }, async (request) => service.repository.session(request.params.id, owner(request)));
  app.patch<{ Params: { id: string }; Body: { title: string } }>("/sessions/:id", { schema: { params, body: {
    type: "object", required: ["title"], additionalProperties: false, properties: { title: { type: "string", minLength: 1, maxLength: 200, pattern: "\\S" } },
  } } }, async (request) => service.repository.rename(request.params.id, owner(request), request.body.title));
  app.delete<{ Params: { id: string } }>("/sessions/:id", { schema: { params } }, async (request, reply) => {
    await service.remove(owner(request), request.params.id); return reply.code(204).send();
  });
  app.get<{ Params: { id: string } }>("/sessions/:id/history", { schema: { params } }, async (request) => service.history(owner(request), request.params.id));
  app.get<{ Params: { id: string } }>("/sessions/:id/runs", { schema: { params } }, async (request) => service.repository.runs(request.params.id, owner(request)));
  app.post<{ Params: { id: string }; Body: { instruction: string } }>("/sessions/:id/runs", { schema: { params, body: {
    type: "object", required: ["instruction"], additionalProperties: false,
    properties: { instruction: { type: "string", minLength: 1, maxLength: 32000, pattern: "\\S" } },
  } } }, async (request, reply) => {
    const id = await service.start(owner(request), request.params.id, request.body.instruction);
    return reply.code(202).send({ run_id: id });
  });
  app.get<{ Params: { id: string } }>("/runs/:id", { schema: { params } }, async (request) => service.repository.run(request.params.id, owner(request)));
  app.post<{ Params: { id: string } }>("/runs/:id/cancel", { schema: { params } }, async (request, reply) => {
    await service.cancel(owner(request), request.params.id); return reply.code(202).send({ status: "cancellation_requested" });
  });
  app.get<{ Params: { id: string }; Querystring: { after?: string } }>("/runs/:id/events", { schema: { params, querystring: {
    type: "object", additionalProperties: false, properties: { after: { type: "string", pattern: "^[0-9]{1,15}$" } },
  } } }, async (request) => service.repository.events(request.params.id, owner(request), Number(request.query.after ?? 0)));
  app.addHook("onClose", async () => service.close());
  return app;
}
