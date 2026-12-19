// Defines owner-scoped session/run APIs, GitHub browser login and repository discovery with CSRF protection.
import { timingSafeEqual } from "node:crypto";
import Fastify, { type FastifyRequest } from "fastify";
import { HttpError } from "../db/repository.js";
import { UUID_PATTERN } from "./config.js";
import { SessionService } from "./service.js";
import { Budgets } from "../quotas/budgets.js";
import { GitHubAuth, readCookie } from "../github/auth.js";
import { runStreams } from "./stream.js";

export function createApp(service: SessionService, identities: ReadonlyMap<string, string>, github?: GitHubAuth, executionCheck?: () => Promise<void>) {
  const app = Fastify({ logger: false, bodyLimit: 65536,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } } });
  const owners = new WeakMap<FastifyRequest, string>();
  const stream = runStreams(app, service.repository);
  const owner = (request: FastifyRequest) => {
    const id = owners.get(request); if (!id) throw new HttpError(401, "Authentication required."); return id;
  };
  const params = { type: "object", required: ["id"], additionalProperties: false,
    properties: { id: { type: "string", pattern: UUID_PATTERN } } };
  app.addHook("onRequest", async (request, reply) => {
    reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer");
    const path = request.url.split("?")[0];
    if (["/", "/healthz", "/readyz", "/auth/config", "/auth/github/login", "/auth/github/callback"].includes(path!) ||
        (request.method === "GET" && (/^\/assets\//.test(path!) || /^\/chat\/[^/]+$/.test(path!)))) return;
    const token = request.headers.authorization?.match(/^Bearer (.+)$/)?.[1] ?? "";
    let user: string | undefined;
    for (const [expected, id] of identities) {
      const a = Buffer.from(token), b = Buffer.from(expected);
      if (a.length === b.length && timingSafeEqual(a, b)) user = id;
    }
    if (!user && github && !request.headers.authorization) {
      user = await github.identity(request.headers.cookie);
      if (user && !["GET", "HEAD", "OPTIONS"].includes(request.method) && request.headers.origin !== github.client.settings.origin)
        throw new HttpError(403, "A same-origin request is required for this operation.");
    }
    if (!user) return reply.code(401).send({ error: "Authentication required." });
    owners.set(request, user);
  });
  app.get("/auth/github/login", async (request, reply) => {
    if (!github) throw new HttpError(503, "GitHub login is not configured.");
    // Bind the login cookie to the callback host, even when opened through a local alias.
    if (request.headers.host !== new URL(github.client.settings.origin).host)
      return reply.redirect(`${github.client.settings.origin}/auth/github/login`);
    if (await github.identity(request.headers.cookie))
      return reply.redirect(`${github.client.settings.origin}/`);
    const login = await github.begin(); return reply.header("set-cookie", login.cookie).redirect(login.url);
  });
  app.get<{ Querystring: { code?: string; state?: string; error?: string; iss?: string } }>("/auth/github/callback", { schema: { querystring: {
    type: "object", additionalProperties: false, properties: { code: { type: "string", minLength: 1, maxLength: 1024 },
      state: { type: "string", maxLength: 128 }, iss: { type: "string", enum: ["https://github.com/login/oauth"] },
      error: { type: "string", maxLength: 200 }, error_description: { type: "string", maxLength: 2000 }, error_uri: { type: "string", maxLength: 2000 } },
  } } }, async (request, reply) => {
    if (!github) throw new HttpError(503, "GitHub login is not configured.");
    const { code, state } = request.query;
    if (!code || !state || request.query.error) throw new HttpError(400, "GitHub login was denied or is incomplete; restart sign-in.");
    const cookies = await github.callback(code, state, readCookie(request.headers.cookie, github.stateCookie));
    return reply.header("set-cookie", cookies).redirect(`${github.client.settings.origin}/`);
  });
  app.get("/auth/config", async () => ({ mode: github ? "github" : "development" }));
  app.get("/github/connect", async (_request, reply) => {
    if (!github) throw new HttpError(503, "GitHub integration is not configured.");
    const info = await github.client.rest("/app", github.client.jwt());
    if (typeof info.slug !== "string" || !/^[a-z0-9-]+$/.test(info.slug)) throw new HttpError(502, "Invalid GitHub App identity.");
    return reply.redirect(`https://github.com/apps/${info.slug}/installations/new`);
  });
  app.get("/auth/me", async (request) => github ? github.me(owner(request)) : { id: owner(request), development: true });
  app.post("/auth/logout", async (request, reply) => {
    if (!github) throw new HttpError(400, "Development tokens are managed through local configuration.");
    return reply.header("set-cookie", await github.logout(request.headers.cookie)).code(204).send();
  });
  app.setErrorHandler((error, _request, reply) => {
    const known = error as { statusCode?: number; code?: string; validation?: unknown };
    const status = known.validation ? 400 : known.code === "23505" ? 409 : known.statusCode ?? 500;
    const message = error instanceof HttpError ? error.message : status === 400 ? "Invalid request." : status === 409 ? "An active run already exists." : "Request failed. Check service availability.";
    return reply.code(status >= 400 && status < 600 ? status : 500).send({ error: message });
  });
  app.get("/healthz", async () => ({ status: "ok" }));
  app.get("/readyz", async (_request, reply) => {
    try {
      await service.repository.pool.query("SELECT 1"); await service.objects.ready();
      await executionCheck?.(); return { status: "ready" };
    } catch { return reply.code(503).send({ status: "unavailable", error: "Check PostgreSQL, object storage, Redis, the worker and Docker. Start or restart npm start." }); }
  });
  app.get("/models", async () => [{ id: service.model.model, name: service.model.model }]);
  app.get("/usage", async (request) => {
    const { tokens, resets, storedBytes, computeMs, webRequests } = await new Budgets(service.repository.pool).usage(owner(request));
    // Only expose rounded utilization. Raw balances and deployment limits stay internal.
    const percent = (used: number, limit: number) => Math.min(100, Math.round(100 * used / Math.max(1, limit)));
    return {
      percentUsed: { hourly: percent(tokens.hourly, tokens.hourlyLimit), weekly: percent(tokens.weekly, tokens.weeklyLimit) },
      resets, storedBytes, computeMs, webRequests,
    };
  });
  app.get("/workspaces", async () => [...service.workspaces.keys()].map((id) => ({ id })));
  const page = { type: "string", pattern: "^[1-9][0-9]{0,2}$" };
  const installationId = { type: "string", pattern: "^[1-9][0-9]{0,15}$" };
  app.get<{ Querystring: { page?: string } }>("/github/installations", { schema: { querystring: { type: "object", additionalProperties: false, properties: { page } } } }, async (request) => {
    if (!service.github) throw new HttpError(503, "GitHub integration is not configured.");
    return service.github.installations(owner(request), Number(request.query.page ?? 1));
  });
  app.get<{ Params: { installation: string }; Querystring: { page?: string } }>("/github/installations/:installation/repositories", { schema: {
    params: { type: "object", required: ["installation"], properties: { installation: installationId } },
    querystring: { type: "object", additionalProperties: false, properties: { page } },
  } }, async (request) => {
    if (!service.github) throw new HttpError(503, "GitHub integration is not configured.");
    return service.github.repositories(owner(request), Number(request.params.installation), Number(request.query.page ?? 1));
  });
  app.get<{ Querystring: { fullName: string; installationId?: string; page?: string } }>("/github/branches", { schema: { querystring: {
    type: "object", required: ["fullName"], additionalProperties: false,
    properties: { fullName: { type: "string", maxLength: 140 }, installationId, page },
  } } }, async (request) => {
    if (!service.github) throw new HttpError(503, "GitHub integration is not configured.");
    return service.github.branches(owner(request), { fullName: request.query.fullName,
      ...(request.query.installationId ? { installationId: Number(request.query.installationId) } : {}) }, Number(request.query.page ?? 1));
  });
  app.get<{ Querystring: { fullName: string; installationId?: string; page?: string } }>("/github/issues", { schema: { querystring: {
    type: "object", required: ["fullName"], additionalProperties: false,
    properties: { fullName: { type: "string", maxLength: 140 }, installationId, page },
  } } }, async (request) => {
    if (!service.github) throw new HttpError(503, "GitHub integration is not configured.");
    return service.github.issues(owner(request), { fullName: request.query.fullName,
      ...(request.query.installationId ? { installationId: Number(request.query.installationId) } : {}) }, Number(request.query.page ?? 1));
  });
  app.post<{ Body: { workspace?: string; repository?: { fullName: string; installationId?: number; branch?: string; issueNumber?: number }; title?: string } }>("/sessions", { schema: { body: {
    type: "object", additionalProperties: false, oneOf: [{ required: ["workspace"], not: { required: ["repository"] } }, { required: ["repository"], not: { required: ["workspace"] } }],
    properties: { workspace: { type: "string", minLength: 1, maxLength: 64 }, title: { type: "string", minLength: 1, maxLength: 200, pattern: "\\S" },
      repository: { type: "object", required: ["fullName"], additionalProperties: false, properties: {
        fullName: { type: "string", minLength: 3, maxLength: 140 }, installationId: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
        branch: { type: "string", minLength: 1, maxLength: 200 },
        issueNumber: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
      } },
    },
  } } }, async (request, reply) => reply.code(201).send(request.body.repository
    ? await service.createRepository(owner(request), request.body.repository, request.body.title ?? "New session")
    : await service.create(owner(request), request.body.workspace!, request.body.title ?? "New session")));
  app.get("/sessions", async (request) => service.repository.sessions(owner(request)));
  app.get<{ Params: { id: string } }>("/sessions/:id", { schema: { params } }, async (request) => service.repository.session(request.params.id, owner(request)));
  app.patch<{ Params: { id: string }; Body: { title: string } }>("/sessions/:id", { schema: { params, body: {
    type: "object", required: ["title"], additionalProperties: false, properties: { title: { type: "string", minLength: 1, maxLength: 200, pattern: "\\S" } },
  } } }, async (request) => service.repository.rename(request.params.id, owner(request), request.body.title));
  app.delete<{ Params: { id: string } }>("/sessions/:id", { schema: { params } }, async (request, reply) => {
    const complete = await service.remove(owner(request), request.params.id);
    return complete ? reply.code(204).send() : reply.code(202).send({ cleanup: "pending" });
  });
  app.get<{ Params: { id: string } }>("/sessions/:id/history", { schema: { params } }, async (request) => service.history(owner(request), request.params.id));
  app.get<{ Params: { id: string } }>("/sessions/:id/checkpoints", { schema: { params } }, async (request) => service.checkpoints(owner(request), request.params.id));
  app.post<{ Params: { id: string }; Body: { target: string; expected: string } }>("/sessions/:id/restore", { schema: { params, body: {
    type: "object", required: ["target", "expected"], additionalProperties: false,
    properties: { target: params.properties.id, expected: params.properties.id },
  } } }, async (request, reply) => {
    await service.restore(owner(request), request.params.id, request.body.target, request.body.expected);
    return reply.code(204).send();
  });
  app.post<{ Params: { id: string } }>("/sessions/:id/reviews", { schema: { params } }, async (request, reply) => reply.code(201).send(await service.reviews.create(owner(request), request.params.id)));
  app.get<{ Params: { id: string } }>("/sessions/:id/reviews", { schema: { params } }, async (request) => service.reviews.list(owner(request), request.params.id));
  app.get<{ Params: { id: string } }>("/sessions/:id/publications", { schema: { params } }, async (request) => service.publishing.list(owner(request), request.params.id));
  app.get<{ Params: { id: string } }>("/reviews/:id", { schema: { params } }, async (request) => service.reviews.get(owner(request), request.params.id));
  app.get<{ Params: { id: string } }>("/reviews/:id/patch", { schema: { params } }, async (request, reply) => reply
    .header("content-type", "text/x-patch; charset=utf-8").header("content-disposition", `attachment; filename="zuse-${request.params.id}.patch"`)
    .send(await service.reviews.patch(owner(request), request.params.id)));
  app.post<{ Params: { id: string }; Body: { mode: "direct" | "fork"; installationId: number; forkName?: string; title: string; body?: string; draft?: boolean; push?: boolean } }>("/reviews/:id/publish-plan", { schema: { params, body: {
    type: "object", required: ["mode", "installationId", "title"], additionalProperties: false,
    properties: { mode: { type: "string", enum: ["direct", "fork"] }, installationId: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
      push: { type: "boolean" }, draft: { type: "boolean" }, forkName: { type: "string", minLength: 1, maxLength: 100, pattern: "^[A-Za-z0-9_.-]+$" }, title: { type: "string", minLength: 1, maxLength: 200, pattern: "\\S" }, body: { type: "string", maxLength: 10000 } },
  } } }, async (request, reply) => reply.code(201).send(await service.publishing.plan(owner(request), request.params.id, request.body)));
  app.get<{ Params: { id: string } }>("/publications/:id", { schema: { params } }, async (request) => service.publishing.get(owner(request), request.params.id));
  for (const operation of ["approve", "retry"] as const) app.post<{ Params: { id: string }; Body: { approvalHash: string; approveFork?: boolean } }>(`/publications/:id/${operation}`, { schema: { params, body: {
    type: "object", required: ["approvalHash"], additionalProperties: false, properties: { approvalHash: { type: "string", pattern: "^[0-9a-f]{64}$" }, approveFork: { type: "boolean" } },
  } } }, async (request, reply) => reply.code(202).send({ publication_id: await service.publishing.approve(owner(request), request.params.id, request.body.approvalHash, request.body.approveFork ?? false, operation === "retry") }));
  app.get<{ Params: { id: string }; Querystring: { after?: string } }>("/publications/:id/events", { schema: { params, querystring: { type: "object", additionalProperties: false,
    properties: { after: { type: "string", pattern: "^[0-9]{1,15}$" } } } } }, async (request) => service.publishing.events(owner(request), request.params.id, Number(request.query.after ?? 0)));
  app.get<{ Params: { id: string } }>("/sessions/:id/questions", { schema: { params } }, async (request) => service.questions(owner(request), request.params.id));
  app.post<{ Params: { id: string }; Body: { answer: string } }>("/questions/:id/answer", { schema: { params, body: {
    type: "object", required: ["answer"], additionalProperties: false, properties: { answer: { type: "string", minLength: 1, maxLength: 8000, pattern: "\\S" } },
  } } }, async (request, reply) => reply.code(202).send({ run_id: await service.answer(owner(request), request.params.id, request.body.answer) }));
  app.get<{ Params: { id: string }; Querystring: { before?: string; limit?: string } }>("/sessions/:id/runs", { schema: { params, querystring: {
    type: "object", additionalProperties: false, properties: { before: params.properties.id, limit: { type: "string", pattern: "^([1-9][0-9]?|100)$" } },
  } } }, async (request) => service.repository.runs(request.params.id, owner(request), request.query.before, Number(request.query.limit ?? 100)));
  app.post<{ Params: { id: string }; Body: { instruction: string; requestId?: string; images?: string[] } }>("/sessions/:id/runs", { bodyLimit: 7 * 1024 * 1024, schema: { params, body: {
    type: "object", required: ["instruction"], additionalProperties: false,
    properties: { instruction: { type: "string", minLength: 1, maxLength: 32000, pattern: "\\S" }, requestId: params.properties.id,
      images: { type: "array", maxItems: 4, items: { type: "string" } } },
  } } }, async (request, reply) => {
    const id = await service.start(owner(request), request.params.id, request.body.instruction, request.body.requestId, request.body.images);
    return reply.code(202).send({ run_id: id });
  });
  app.get<{ Params: { id: string } }>("/runs/:id", { schema: { params } }, async (request) => service.repository.run(request.params.id, owner(request)));
  app.post<{ Params: { id: string } }>("/runs/:id/cancel", { schema: { params } }, async (request, reply) => {
    await service.cancel(owner(request), request.params.id); return reply.code(202).send({ status: "cancellation_requested" });
  });
  app.get<{ Params: { id: string }; Querystring: { after?: string } }>("/runs/:id/events", { schema: { params, querystring: {
    type: "object", additionalProperties: false, properties: { after: { type: "string", pattern: "^[0-9]{1,15}$" } },
  } } }, async (request, reply) => request.headers.accept?.includes("text/event-stream")
    ? stream(reply, owner(request), request.params.id, request.query.after ?? String(request.headers["last-event-id"] ?? "0"))
    : service.repository.events(request.params.id, owner(request), Number(request.query.after ?? 0)));
  app.addHook("onClose", async () => service.close());
  return app;
}
