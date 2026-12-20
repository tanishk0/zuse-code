// Exercises real archive restoration, durable Pi context, interrupted-run recovery in Docker.
import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { SavedSession } from "../../src/sessions/session.js";
import { WorkspaceBundles } from "../../src/sessions/bundles.js";
import { atomicWrite, SessionStore } from "../support/session-store.js";
import { DockerSandbox } from "../../src/sandbox/docker.js";
import { dockerCommand } from "../../src/sandbox/process.js";
import type { AgentConfig } from "../../src/config.js";
import type { AgentEvent } from "../../src/events.js";

async function createSession(config: AgentConfig, workspace: string, { root }: { root: string }) {
  const store = await SessionStore.create(root, config);
  try {
    const sandbox = await DockerSandbox.create(workspace, { sessionId: store.state.id });
    try {
      const history = JSON.stringify(SessionManager.inMemory(store.directory).getHeader()) + "\n";
      await store.commit(history, "initial import", file => sandbox.checkpoint(file));
    } finally { await sandbox.dispose(); }
    return await SavedSession.open(config, store.state.id, { store });
  } catch (error) { await store.close(); throw error; }
}

function reply(res: ServerResponse, text?: string, tool?: { name: string; args: object }) {
  const delta = tool ? { role: "assistant", tool_calls: [{ index: 0, id: `call-${Math.random()}`, type: "function",
    function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] } : { role: "assistant", content: text };
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(`data: ${JSON.stringify({ id: "reply", model: "test", choices: [{ index: 0, delta,
    finish_reason: tool ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
}

test("workspace archives preserve binary files, executable modes, symlinks, added and deleted files", { timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "zuse-archives-"));
  let first: DockerSandbox | undefined;
  let restored: DockerSandbox | undefined;
  try {
    await writeFile(join(root, "delete-me.txt"), "initial");
    first = await DockerSandbox.create(root);
    await first.execute("exec_command", { cmd: "rm delete-me.txt; printf '#!/bin/sh\\necho restored\\n' > run.sh; chmod +x run.sh; ln -s run.sh link; printf '\\000\\377\\001' > binary.dat" });
    const archive = join(root, "workspace.tar");
    await first.checkpoint(archive);
    await first.dispose();
    const git = new WorkspaceBundles(root);
    await git.save("first", archive);
    const rebuilt = join(root, "rebuilt.tar");
    await git.extract("first", rebuilt);
    assert.deepEqual(await readFile(rebuilt), await readFile(archive));
    restored = await DockerSandbox.create(undefined, { archive: rebuilt });
    const result = await restored.execute("exec_command", { cmd: "test ! -e delete-me.txt && test -L link && test -x run.sh && ./link && od -An -tx1 binary.dat" });
    const content = JSON.stringify(result);
    assert.match(content, /restored/);
    assert.match(content, /00 ff 01/);
  } finally {
    await first?.dispose(); await restored?.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("session survives app restart with prior messages in the next model request", { timeout: 120000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "zuse-persist-"));
  const workspace = join(root, "input");
  const { mkdir } = await import("node:fs/promises"); await mkdir(workspace);
  await writeFile(join(workspace, "original.txt"), "original");
  await mkdir(join(workspace, ".zuse", "rules"), { recursive: true });
  await mkdir(join(workspace, "src"));
  await writeFile(join(workspace, "ZUSE.md"), "guide-root-73");
  await writeFile(join(workspace, "src", "ZUSE.md"), "guide-nested-73");
  await writeFile(join(workspace, ".zuse", "rules", "text.md"), "---\npaths: src/**/*.txt\n---\nrule-text-73");
  await writeFile(join(workspace, ".zuse", "private.md"), "not-for-import-73");
  let step = 0;
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    let input = ""; for await (const chunk of req) input += String(chunk); requests.push(input);
    switch (step++) {
      case 0: reply(res, undefined, { name: "write", args: { path: "src/remember.txt", content: "orchid-73" } }); break;
      case 1: reply(res, "Saved orchid-73."); break;
      case 2: reply(res, undefined, { name: "read", args: { path: "src/remember.txt" } }); break;
      default: reply(res, "The saved value is orchid-73.");
    }
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const config: AgentConfig = { apiKey: "test-private-key", baseUrl: `http://127.0.0.1:${address.port}/v1`, model: "test",
    contextWindow: 32768, maxTokens: 4096, timeoutMs: 30000 };
  let session: SavedSession | undefined;
  const options = { root: join(root, "sessions") };
  try {
    session = await createSession(config, workspace, options);
    const id = session.id;
    assert.equal(await session.prompt("Remember orchid-73 in a file.", () => {}), "completed");
    assert.match(requests[0]!, /guide-root-73/);
    assert.doesNotMatch(requests[0]!, /guide-nested-73|rule-text-73|not-for-import-73/);
    assert.match(requests[1]!, /guide-nested-73/);
    assert.match(requests[1]!, /rule-text-73/);
    const firstContainer = session.containerName!;
    await session.close(); session = undefined;
    await assert.rejects(dockerCommand(["inspect", firstContainer]), /no such/i);
    // Changing the input directory must not change the restored workspace.
    await writeFile(join(workspace, "original.txt"), "host-only-change");
    session = await SavedSession.open(config, id, { store: await SessionStore.open(options.root, id) });
    assert.equal(session.containerName, undefined);
    const events: AgentEvent[] = [];
    assert.equal(await session.prompt("Read the file I asked you to remember.", (event) => events.push(event)), "completed");
    assert.ok(requests[2]?.includes("Remember orchid-73 in a file."));
    assert.match(JSON.parse(requests[2]!).messages.find((m: {content: string}) =>
      m.content?.startsWith?.("Zuse context snapshot")).content, /src\/remember.txt/);
    assert.ok(events.some((event) => event.type === "tool.completed" && event.text.includes("orchid-73")));
    assert.match(await readFile(join(session.store.directory, `run-${session.store.state.lastRun!.id}.jsonl`), "utf8"), /"role":"user"/);
    assert.equal(await readFile(join(workspace, "original.txt"), "utf8"), "host-only-change");
  } finally {
    await session?.close();
    const stopped = new Promise<void>((accept) => server.close(() => accept())); server.closeAllConnections(); await stopped;
    await rm(root, { recursive: true, force: true });
  }
});

test("Sessions resume with current model credentials and replace lost idle compute", { timeout: 90000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "zuse-rotation-"));
  const workspace = join(root, "input");
  const { mkdir } = await import("node:fs/promises"); await mkdir(workspace);
  await writeFile(join(workspace, "original.txt"), "original");
  const requests: Array<{ body: string; authorization?: string }> = [];
  const server = createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += chunk;
    requests.push({ body, authorization: req.headers.authorization });
    const step = requests.length;
    if (step === 1) reply(res, undefined, { name: "write", args: { path: "remember.txt", content: "saved-before-rotation" } });
    else if (step % 2 === 1) reply(res, undefined, { name: "read", args: { path: "remember.txt" } });
    else reply(res, "Files and history are available.");
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert.ok(address && typeof address !== "string");
  let current: AgentConfig = { apiKey: "original-key", model: "original-model", baseUrl: `http://127.0.0.1:${address.port}/v1`, contextWindow: 32768, maxTokens: 4096 };
  const options = { root: join(root, "sessions") };
  let session: SavedSession | undefined;
  try {
    session = await createSession(current, workspace, options);
    const id = session.id;
    assert.equal(await session.prompt("Remember this task across model changes.", () => {}), "completed");
    await session.close();
    current = { ...current, model: "replacement-model", apiKey: "replacement-key", maxTokens: 2048 };
    session = await SavedSession.open(current, id, { store: await SessionStore.open(options.root, id) });
    const events: AgentEvent[] = [];
    assert.equal(await session.prompt("Read the saved file.", (event) => events.push(event)), "completed");
    assert.equal(JSON.parse(requests[2]!.body).model, "replacement-model");
    assert.equal(requests[2]!.authorization, "Bearer replacement-key");
    assert.match(requests[2]!.body, /Remember this task across model changes/);
    assert.match(JSON.stringify(events), /saved-before-rotation/);
    await dockerCommand(["rm", "-f", session.containerName!]);
    assert.equal(await session.prompt("Continue after Docker lost the idle container.", () => {}), "completed");
    assert.match(requests[4]!.body, /Read the saved file/);
    current = { ...current, model: "third-model", apiKey: "third-key" };
    await session.close();
    session = await SavedSession.open(current, id, { store: await SessionStore.open(options.root, id) });
    assert.equal(await session.prompt("Continue with the new model.", () => {}), "completed");
    assert.equal(JSON.parse(requests[6]!.body).model, "third-model");
    assert.equal(requests[6]!.authorization, "Bearer third-key");
    assert.equal(session.store.state.model.model, "third-model");
  } finally {
    await session?.close();
    const stopped = new Promise<void>((accept) => server.close(() => accept())); server.closeAllConnections(); await stopped;
    await rm(root, { recursive: true, force: true });
  }
});

test("an interrupted run is marked failed and an orphan container is removed without replaying tools", { timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "zuse-recover-"));
  const config: AgentConfig = { apiKey: "not-used", baseUrl: "http://127.0.0.1:1/v1", model: "test",
    contextWindow: 32768, maxTokens: 4096, timeoutMs: 1000 };
  let session: SavedSession | undefined;
  let orphan: DockerSandbox | undefined;
  try {
    const input = join(root, "input"); const { mkdir } = await import("node:fs/promises"); await mkdir(input);
    await writeFile(join(input, "saved.txt"), "checkpoint");
    const options = { root: join(root, "sessions") };
    session = await createSession(config, input, options);
    const id = session.id;
    await session.close(); session = undefined;
    const state = await SessionStore.read(options.root, id);
    const checkpoint = state.checkpoint!;
    // Reproduce durable state left by a crash after the last committed checkpoint.
    state.lastRun = { id: "11111111-1111-4111-8111-111111111111", status: "running", startedAt: new Date().toISOString() };
    await atomicWrite(join(options.root, id, "state.json"), JSON.stringify(state));
    orphan = await DockerSandbox.create(input, { sessionId: id });
    await orphan.execute("write", { path: "uncommitted.txt", content: "not checkpointed" });
    session = await SavedSession.open(config, id, { store: await SessionStore.open(options.root, id) });
    assert.equal(session.store.state.lastRun?.status, "failed");
    assert.equal(session.store.state.checkpoint?.id, checkpoint.id);
    assert.match(session.store.state.recovery!, /interrupted/);
    assert.equal(session.containerName, undefined, "opening a session must not start or replay work");
    await assert.rejects(dockerCommand(["inspect", orphan.name]), /no such/i);
  } finally {
    await session?.close(); await orphan?.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("a killed app is recovered from the committed pair without replaying its partial shell command", { timeout: 90000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "zuse-real-crash-"));
  let requests = 0;
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume request */ }
    requests++;
    if (requests === 1) reply(res, undefined, { name: "exec_command", args: {
      cmd: "echo partial > /workspace/uncommitted.txt; echo ready-to-crash; sleep 30",
    } });
    else if (requests === 2) reply(res, undefined, { name: "exec_command", args: {
      cmd: "test ! -e /workspace/uncommitted.txt && echo restored-without-replay",
    } });
    else reply(res, "Recovery check passed.");
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const config: AgentConfig = { apiKey: "crash-test-key", baseUrl: `http://127.0.0.1:${address.port}/v1`, model: "test",
    contextWindow: 32768, maxTokens: 4096, timeoutMs: 30000 };
  let session: SavedSession | undefined;
  let child: ChildProcess | undefined;
  let id: string | undefined;
  const sessions = join(root, "sessions");
  try {
    const { mkdir } = await import("node:fs/promises"); const input = join(root, "input"); await mkdir(input);
    await writeFile(join(input, "original.txt"), "saved");
    session = await createSession(config, input, { root: sessions });
    id = session.id; await session.close(); session = undefined;
    child = fork(fileURLToPath(new URL("../support/crash-worker.ts", import.meta.url)), [sessions, id, JSON.stringify(config)], {
      execArgv: ["--import", "tsx"], stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    let errors = ""; child.stderr?.on("data", (data: Buffer) => { errors += data.toString(); }); child.stdout?.resume();
    await new Promise<void>((accept, reject) => {
      const timeout = setTimeout(() => reject(new Error(`Worker did not start its tool: ${errors}`)), 20000);
      child!.once("exit", () => { clearTimeout(timeout); reject(new Error(`Worker exited early: ${errors}`)); });
      child!.on("message", (message: { ready?: boolean; error?: string }) => {
        if (message.ready) { clearTimeout(timeout); accept(); }
        else if (message.error) { clearTimeout(timeout); reject(new Error(message.error)); }
      });
    });
    const exited = once(child, "exit"); child.kill("SIGKILL"); await exited;
    // The crashed process cannot release its lock: let the storage lease become stale.
    const deadline = Date.now() + 15000;
    while (!session) {
      try { session = await SavedSession.open(config, id, { store: await SessionStore.open(sessions, id) }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ELOCKED" || Date.now() >= deadline) throw error;
        await delay(250);
      }
    }
    assert.equal(requests, 1, "opening a crashed session must not call the model");
    assert.equal(session.store.state.lastRun?.status, "failed");
    assert.match(await readFile(join(session.store.directory, `run-${session.store.state.lastRun!.id}.jsonl`), "utf8"), /"role":"user"/);
    const events: AgentEvent[] = [];
    assert.equal(await session.prompt("Check recovery without replaying the command.", (event) => events.push(event)), "completed");
    assert.ok(events.some((event) => event.type === "tool.completed" && event.text.includes("restored-without-replay")));
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await session?.close();
    if (id) await DockerSandbox.removeSessionContainer(id);
    const closed = new Promise<void>((accept) => server.close(() => accept())); server.closeAllConnections(); await closed;
    await rm(root, { recursive: true, force: true });
  }
});

test("an unreadable workspace fails saving without replacing the checkpoint or discarding live files", { timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "zuse-save-failure-"));
  let requests = 0;
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume request */ }
    if (requests++ > 0) return reply(res, "Done.");
    reply(res, undefined, { name: "exec_command", args: { cmd: "echo unsaved > locked.txt; chmod 000 locked.txt" } });
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert.ok(address && typeof address !== "string");
  let session: SavedSession | undefined;
  let id: string | undefined;
  try {
    const { mkdir } = await import("node:fs/promises"); const input = join(root, "input"); await mkdir(input);
    await writeFile(join(input, "original.txt"), "saved");
    session = await createSession({ apiKey: "test-key", model: "test", baseUrl: `http://127.0.0.1:${address.port}/v1`,
      contextWindow: 32768, maxTokens: 4096, timeoutMs: 20000 }, input, { root: join(root, "sessions") });
    id = session.id;
    const checkpoint = session.store.state.checkpoint!.id;
    assert.equal(await session.prompt("Create the requested file.", () => {}), "failed");
    assert.equal(session.store.state.checkpoint!.id, checkpoint);
    const name = session.containerName!;
    await assert.rejects(session.close(), /retained for inspection/);
    assert.ok(await dockerCommand(["inspect", name]));
    session = undefined;
  } finally {
    if (session) await session.close().catch(() => {});
    if (id) await DockerSandbox.removeSessionContainer(id);
    const closed = new Promise<void>((accept) => server.close(() => accept())); server.closeAllConnections(); await closed;
    await rm(root, { recursive: true, force: true });
  }
});
