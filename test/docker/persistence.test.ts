// Exercises real archive restoration, durable Pi context, idle compute shutdown and interrupted-run recovery in Docker.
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
import { SavedSession } from "../../src/sessions/session.js";
import { atomicWrite, SessionStore } from "../../src/sessions/store.js";
import { DockerSandbox } from "../../src/sandbox/docker.js";
import { dockerCommand } from "../../src/sandbox/process.js";
import type { AgentConfig } from "../../src/config.js";
import type { AgentEvent } from "../../src/events.js";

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
    await first.execute("bash", { command: "rm delete-me.txt; printf '#!/bin/sh\\necho restored\\n' > run.sh; chmod +x run.sh; ln -s run.sh link; printf '\\000\\377\\001' > binary.dat" });
    const archive = join(root, "workspace.tar");
    await first.checkpoint(archive);
    await first.dispose();
    restored = await DockerSandbox.create(undefined, { archive });
    const result = await restored.execute("bash", { command: "test ! -e delete-me.txt && test -L link && test -x run.sh && ./link && od -An -tx1 binary.dat" });
    const content = JSON.stringify(result);
    assert.match(content, /restored/);
    assert.match(content, /00 ff 01/);
  } finally {
    await first?.dispose(); await restored?.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("session survives app restart and idle shutdown with prior messages in the next model request", { timeout: 120000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "zuse-persist-"));
  const workspace = join(root, "input");
  const { mkdir } = await import("node:fs/promises"); await mkdir(workspace);
  await writeFile(join(workspace, "original.txt"), "original");
  let step = 0;
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    let input = ""; for await (const chunk of req) input += String(chunk); requests.push(input);
    switch (step++) {
      case 0: reply(res, undefined, { name: "write", args: { path: "remember.txt", content: "orchid-73" } }); break;
      case 1: reply(res, "Saved orchid-73."); break;
      case 2: reply(res, undefined, { name: "read", args: { path: "remember.txt" } }); break;
      default: reply(res, "The saved value is orchid-73.");
    }
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const config: AgentConfig = { apiKey: "test-private-key", baseUrl: `http://127.0.0.1:${address.port}/v1`, model: "test",
    contextWindow: 32768, maxTokens: 4096, timeoutMs: 30000 };
  let session: SavedSession | undefined;
  const options = { root: join(root, "sessions"), idleTimeoutMs: 150 };
  try {
    session = await SavedSession.create(config, workspace, options);
    const id = session.id;
    const firstContainer = session.containerName!;
    assert.equal(await session.prompt("Remember orchid-73 in a file.", () => {}), "completed");
    await session.close(); session = undefined;
    await assert.rejects(dockerCommand(["inspect", firstContainer]), /no such/i);
    // Changing the input directory must not change the restored workspace.
    await writeFile(join(workspace, "original.txt"), "host-only-change");
    session = await SavedSession.open(config, id, options);
    assert.equal(session.containerName, undefined);
    const events: AgentEvent[] = [];
    assert.equal(await session.prompt("Read the file I asked you to remember.", (event) => events.push(event)), "completed");
    assert.ok(requests[2]?.includes("Remember orchid-73 in a file."));
    assert.ok(events.some((event) => event.type === "tool.completed" && event.text.includes("orchid-73")));
    assert.ok((await session.history()).some((message) => message.role === "user"));
    // Wait for the timer, not the explicit /sleep path.
    const deadline = Date.now() + 12000;
    while (session.containerName && Date.now() < deadline) await delay(50);
    assert.equal(session.containerName, undefined, "idle timer did not remove compute");
    assert.equal(await session.prompt("Continue after idle shutdown.", () => {}), "completed");
    assert.equal(await readFile(join(workspace, "original.txt"), "utf8"), "host-only-change");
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
    session = await SavedSession.create(config, input, options);
    const id = session.id;
    await session.close(); session = undefined;
    const state = await SessionStore.read(options.root, id);
    const checkpoint = state.checkpoint!;
    // Reproduce durable state left by a crash after the last committed checkpoint.
    state.lastRun = { id: "11111111-1111-4111-8111-111111111111", status: "running", startedAt: new Date().toISOString() };
    await atomicWrite(join(options.root, id, "state.json"), JSON.stringify(state));
    orphan = await DockerSandbox.create(input, { sessionId: id });
    await orphan.execute("write", { path: "uncommitted.txt", content: "not checkpointed" });
    session = await SavedSession.open(config, id, options);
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
    if (requests === 1) reply(res, undefined, { name: "bash", args: {
      command: "echo partial > /workspace/uncommitted.txt; echo ready-to-crash; sleep 30",
    } });
    else if (requests === 2) reply(res, undefined, { name: "bash", args: {
      command: "test ! -e /workspace/uncommitted.txt && echo restored-without-replay",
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
    session = await SavedSession.create(config, input, { root: sessions });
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
      try { session = await SavedSession.open(config, id, { root: sessions }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ELOCKED" || Date.now() >= deadline) throw error;
        await delay(250);
      }
    }
    assert.equal(requests, 1, "opening a crashed session must not call the model");
    assert.equal(session.store.state.lastRun?.status, "failed");
    assert.ok((await session.history()).some((message) => message.role === "user"));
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
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume request */ }
    reply(res, undefined, { name: "bash", args: { command: "echo unsaved > locked.txt; chmod 000 locked.txt" } });
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert.ok(address && typeof address !== "string");
  let session: SavedSession | undefined;
  let id: string | undefined;
  try {
    const { mkdir } = await import("node:fs/promises"); const input = join(root, "input"); await mkdir(input);
    await writeFile(join(input, "original.txt"), "saved");
    session = await SavedSession.create({ apiKey: "test-key", model: "test", baseUrl: `http://127.0.0.1:${address.port}/v1`,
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
