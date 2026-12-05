// Serves the compiled React application on the API origin while leaving product endpoints authenticated.
import { access } from "node:fs/promises";
import { resolve } from "node:path";
import staticFiles from "@fastify/static";
import type { FastifyInstance } from "fastify";

export async function serveFrontend(app: FastifyInstance) {
  const root = resolve("web/dist");
  try {
    await access(resolve(root, "index.html"));
  } catch {
    return;
  }
  await app.register(staticFiles, {
    root: resolve(root, "assets"),
    prefix: "/assets/",
    decorateReply: false,
  });
  // A second root is used only for the fixed entry document, never arbitrary user paths.
  await app.register(staticFiles, { root, serve: false });
  for (const path of ["/", "/chat/:id"])
    app.get(path, async (_request, reply) =>
      reply
        .header(
          "content-security-policy",
          "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
        )
        .header("x-content-type-options", "nosniff")
        .sendFile("index.html"),
    );
}
