// Starts terminal chats or one-shot tasks and manages the selected backend, interrupts and shutdown.
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { createMinimalAgent } from "./agent.js";
import { ModelConfigSource } from "./model-config.js";
import { redact, type AgentEvent } from "./events.js";
import { SavedSession } from "./sessions/session.js";
import { SessionStore } from "./sessions/store.js";
import { database } from "./db/database.js";
import { Repository } from "./db/repository.js";
import { PostgresSessionStore } from "./sessions/postgres-store.js";
import { ObjectStorage, storageOptions } from "./storage/s3.js";
import { DEV_USER_ID, UUID_PATTERN } from "./api/config.js";

function display(event: AgentEvent) {
  switch (event.type) {
    case "run.started": process.stdout.write("\n[working]\n"); break;
    case "assistant.delta": process.stdout.write(event.text); break;
    case "tool.started": process.stdout.write(`\n[tool ${event.name}]\n`); break;
    case "tool.output": break; // Pi partial results may be cumulative; print finalized output once.
    case "tool.completed":
      process.stdout.write(`${event.text}\n[${event.name}: ${event.isError ? "error" : "ok"}]\n`); break;
    case "run.finished":
      process.stdout.write(`\n[${event.status}]${event.error ? ` ${event.error}` : ""}\n`); break;
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    workspace: { type: "string", default: "examples/fixture" },
    backend: { type: "string", default: "docker" },
    storage: { type: "string", default: "postgres" },
    session: { type: "string" }, list: { type: "boolean" },
    "sessions-dir": { type: "string", default: ".zuse/sessions" },
    "idle-timeout-ms": { type: "string" },
    prompt: { type: "string" }, help: { type: "boolean", short: "h" },
  } });
  if (values.help) {
    console.log('npm run dev -- [--workspace <import-directory>] [--session <UUID>] [--prompt "instruction"]\nPostgreSQL + S3 is the default storage. --storage local opens Phase 3 filesystem sessions. --list lists sessions.\n--sessions-dir applies only to local storage. --idle-timeout-ms overrides 15 minutes for development.\nDocker is the default; --backend local is ephemeral. /history shows messages; /sleep saves and removes compute; /exit quits.');
    return;
  }
  if (!["postgres", "local"].includes(values.storage)) throw new Error("Storage must be postgres or local.");
  const owner = process.env.ZUSE_DEV_USER_ID ?? DEV_USER_ID;
  if (!new RegExp(UUID_PATTERN).test(owner)) throw new Error("Invalid development user ID.");
  if (values.list) {
    if (values.storage === "local") for (const state of await SessionStore.list(values["sessions-dir"])) {
        console.log(`${state.id}  ${state.updatedAt}  ${state.model.model}  ${state.lastRun?.status ?? "no runs"}`);
      }
    else {
      const pool = database();
      try { for (const row of await new Repository(pool).sessions(owner)) console.log(`${row.id}  ${row.updated_at.toISOString()}  ${row.model_config.model}  ${row.last_run_status ?? "no runs"}`); }
      finally { await pool.end(); }
    }
    return;
  }
  const models = new ModelConfigSource();
  const config = models.config();
  if (!["docker", "local"].includes(values.backend)) throw new Error("Backend must be docker or local.");
  if (values.backend === "local" && values.session) throw new Error("Saved sessions require the Docker backend.");
  let saved: SavedSession | undefined;
  let pool: ReturnType<typeof database> | undefined;
  let objects: ObjectStorage | undefined;
  let postgresStore: PostgresSessionStore | undefined;
  let agent: Awaited<ReturnType<typeof createMinimalAgent>> | undefined;
  let controller: AbortController | undefined;
  let input: ReturnType<typeof createInterface> | undefined;
  let inputClosed = false;
  let interrupted = false;
  const onInterrupt = () => {
    if (controller) controller.abort();
    else { interrupted = true; input?.close(); }
  };
  const onTerminate = () => { interrupted = true; controller?.abort(); input?.close(); };
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onTerminate);
  const run = async (instruction: string) => {
    controller = new AbortController();
    try { return await (saved ?? agent!).prompt(instruction, display, controller.signal); }
    finally { controller = undefined; }
  };
  try {
    if (values.backend === "docker") {
      if (values.storage === "postgres") {
        pool = database(); objects = new ObjectStorage(storageOptions());
        const repository = new Repository(pool);
        await repository.user(owner);
        if (values.session && (await repository.session(values.session, owner)).repository)
          throw new Error("GitHub sessions require the API/worker path so current repository access is checked before execution.");
        const id = values.session ?? (await repository.create(owner, `cli:${values.workspace}`, "CLI session", config)).id;
        postgresStore = await PostgresSessionStore.open(repository, objects, id, owner);
        const pending = (await postgresStore.client.query("SELECT status,lease_token FROM runs WHERE session_id=$1 AND status IN ('queued','running','waiting_for_user') LIMIT 1", [id])).rows[0];
        if (pending && (pending.status !== "running" || pending.lease_token)) throw new Error("This session has worker-managed work. Use the API to answer questions, inspect/cancel it or wait for worker recovery before opening it in the CLI.");
      }
      const options = { root: values["sessions-dir"],
        configSource: () => models.config(),
        ...(postgresStore ? { store: postgresStore } : {}),
        ...(values["idle-timeout-ms"] ? { idleTimeoutMs: Number(values["idle-timeout-ms"]) } : {}),
        onNotice: (message: string) => console.log(`\n[session] ${redact(message, config.apiKey)}`),
      };
      saved = values.session ? await SavedSession.open(config, values.session, options)
        : await SavedSession.create(config, values.workspace, options);
      console.log(`Session: ${saved.id}\nReopen: npm run dev -- --session ${saved.id}`);
    }
    if (interrupted) { process.exitCode = 130; return; }
    if (!saved) agent = await createMinimalAgent(config, values.workspace);
    if (interrupted) { process.exitCode = 130; return; }
    console.log(`Zuse Code — Phase 4\nModel: ${saved?.store.state.model.model ?? config.model}\nBackend: ${values.backend}${saved ? ` (${values.storage === "postgres" ? "PostgreSQL + S3" : "local files"}; sandbox network disabled)` : " (ephemeral trusted local development)"}`);
    if (values.prompt !== undefined) {
      const status = await run(values.prompt);
      process.exitCode = status === "completed" ? 0 : status === "cancelled" ? 130 : 1;
    } else {
      if (!process.stdin.isTTY) throw new Error("Use --prompt when stdin is not an interactive terminal.");
      input = createInterface({ input: process.stdin, output: process.stdout });
      input.on("close", () => { inputClosed = true; });
      input.on("SIGINT", onInterrupt);
      while (!inputClosed && !interrupted) {
        let instruction: string;
        try { instruction = await input.question("\nzuse> "); }
        catch (cause) { if (inputClosed) break; throw cause; }
        if (instruction.trim() === "/exit") break;
        if (instruction.trim() === "/sleep" && saved) { await saved.sleep(); continue; }
        if (instruction.trim() === "/history" && saved) {
          for (const message of await saved.history()) {
            if (!("content" in message)) continue;
            const content = typeof message.content === "string" ? message.content
              : message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
            if (content) console.log(redact(`[${message.role}] ${content.slice(0, 12000)}`, config.apiKey));
          }
          continue;
        }
        if (instruction.trim()) await run(instruction);
      }
    }
  } finally {
    input?.close();
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
    try { agent?.dispose(); await saved?.close(); }
    finally { await postgresStore?.close(); objects?.close(); await pool?.end(); }
  }
}

main().catch((cause: unknown) => {
  const message = cause instanceof Error ? cause.message : "Unexpected failure.";
  console.error(redact(message, process.env.ZUSE_API_KEY ?? ""));
  process.exitCode = 1;
});
