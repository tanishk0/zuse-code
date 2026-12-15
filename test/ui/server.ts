// Boots an isolated local PostgreSQL/S3/Redis/Docker API fixture with scripted model replies for real browser workflow tests.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type ServerResponse } from "node:http";
import { Queue } from "bullmq";
import { DeleteBucketCommand } from "@aws-sdk/client-s3";
import { createApp } from "../../src/api/app.js";
import { serveFrontend } from "../../src/api/frontend.js";
import { SessionService } from "../../src/api/service.js";
import { database, migrate } from "../../src/db/database.js";
import { Repository } from "../../src/db/repository.js";
import { ObjectStorage } from "../../src/storage/s3.js";
import { sweepSandboxes } from "../../src/sandbox/cache.js";
import { AgentWorker } from "../../src/jobs/worker.js";
import { jobSettings } from "../../src/jobs/config.js";
const token = "ui-fixture-token-".repeat(3),
  owner = randomUUID();
const url = new URL(
  process.env.ZUSE_TEST_DATABASE_URL ??
    "postgresql://zuse:zuse-local-development@127.0.0.1:54329/zuse",
);
const endpoint = new URL(
  process.env.ZUSE_TEST_S3_ENDPOINT ?? "http://127.0.0.1:9000",
);
if (
  ![url.hostname, endpoint.hostname].every((host) =>
    ["127.0.0.1", "localhost"].includes(host),
  )
)
  throw new Error("UI fixtures only use local test infrastructure.");
const schema = `ui_${randomUUID().replaceAll("-", "")}`,
  admin = database(url.href);
await admin.query(`CREATE SCHEMA ${schema}`);
url.searchParams.set("options", `-c search_path=${schema}`);
const pool = database(url.href),
  repository = new Repository(pool),
  root = await mkdtemp(join(tmpdir(), "zuse-ui-"));
const bucket = `zuse-ui-${randomUUID()}`,
  objects = new ObjectStorage({
    endpoint: endpoint.href,
    bucket,
    region: "us-east-1",
    accessKeyId: "zuse-local",
    secretAccessKey: "zuse-local-development",
    forcePathStyle: true,
  });
await writeFile(
  join(root, "proof.test.mjs"),
  "import {readFileSync} from 'node:fs'; import {test} from 'node:test'; import assert from 'node:assert/strict'; test('saved proof',()=>assert.equal(readFileSync('proof.txt','utf8'),'browser proof'));\n",
);
function reply(
  res: ServerResponse,
  tool?: { name: string; args: object },
  text = "The proof file is saved. The recorded test passed.",
) {
  const delta = tool
    ? {
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: `call-${randomUUID()}`,
            type: "function",
            function: { name: tool.name, arguments: JSON.stringify(tool.args) },
          },
        ],
      }
    : { role: "assistant", content: text };
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(
    `data: ${JSON.stringify({ id: "ui-test", model: "test", choices: [{ index: 0, delta, finish_reason: tool ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })}\n\ndata: [DONE]\n\n`,
  );
}
let count = 0;
const modelServer = createServer(async (req, res) => {
  for await (const _chunk of req) {
    /* Drain a scripted request without recording secrets or prompts. */
  }
  switch (count++) {
    case 0:
      reply(res, {
        name: "write",
        args: { path: "proof.txt", content: "browser proof" },
      });
      break;
    case 1:
      reply(res, {
        name: "exec_command",
        args: { cmd: "node --test proof.test.mjs" },
      });
      break;
    case 2:
      reply(res, {
        name: "askUser",
        args: {
          question: "Keep the proof file?",
          options: ["Keep it", "Remove it"],
        },
      });
      break;
    case 3:
      reply(res);
      break;
    default:
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": waiting for cancellation\n\n");
  }
});
modelServer.listen(0, "127.0.0.1");
await once(modelServer, "listening");
const address = modelServer.address();
if (!address || typeof address === "string")
  throw new Error("Model fixture failed.");
const model = {
  apiKey: "scripted-no-real-provider-key",
  model: "browser-fixture",
  baseUrl: `http://127.0.0.1:${address.port}/v1`,
  contextWindow: 32768,
  maxTokens: 4096,
  timeoutMs: 60000,
};
const settings = {
  ...jobSettings({ REDIS_URL: "redis://127.0.0.1:16379" }),
  prefix: schema,
  pollMs: 100,
};
const worker = new AgentWorker(repository, objects, model, settings),
  service = new SessionService(
    repository,
    objects,
    model,
    new Map([["fixture", root]]),
  );
const app = createApp(service, new Map([[token, owner]]));
await serveFrontend(app);
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  for (const session of await repository.sessions(owner)) {
    for (const run of await repository.runs(session.id, owner)) {
      if (["queued", "running", "waiting_for_user"].includes(run.status))
        await repository.requestCancel(run.id, owner);
    }
  }
  await worker.close();
  await pool.query("UPDATE sandbox_cache SET idle_since=now()-interval '8 days'");
  await sweepSandboxes(pool, settings.executionHost);
  for (const session of await repository.sessions(owner)) {
    await service.remove(owner, session.id);
  }
  const queue = new Queue("runs", {
    prefix: settings.prefix,
    connection: { host: "127.0.0.1", port: 16379 },
  });
  await queue.obliterate({ force: true });
  await queue.close();
  await objects.client.send(new DeleteBucketCommand({ Bucket: bucket }));
  objects.close();
  const closed = new Promise<void>((accept) =>
    modelServer.close(() => accept()),
  );
  modelServer.closeAllConnections();
  await closed;
  await pool.end();
  await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  await admin.end();
  await rm(root, { recursive: true, force: true });
  await app.close(); // Health disappears only after test data has actually been removed.
}
app.post("/__test/cleanup", async (_request, response) => {
  response.code(202).send({ stopping: true });
  setImmediate(() => {
    void stop().catch(() => {
      process.exitCode = 1;
    });
  });
});
try {
  await migrate(pool);
  await objects.initialize();
  await repository.user(owner);
  await worker.start();
  await app.listen({ host: "127.0.0.1", port: 3317 });
} catch (error) {
  await stop();
  throw error;
}
process.once("SIGINT", () => {
  void stop();
});
process.once("SIGTERM", () => {
  void stop();
});
