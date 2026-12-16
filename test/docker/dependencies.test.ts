// Downloads a small real public package and verifies offline lifecycle/build/test and resumability.
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { createMinimalAgent } from "../../src/agent.js";
import type { AgentEvent } from "../../src/events.js";
import { DockerSandbox } from "../../src/sandbox/docker.js";
import { dockerCommand } from "../../src/sandbox/process.js";

const text = (result: Awaited<ReturnType<DockerSandbox["execute"]>>) => JSON.stringify(result.content);
test("npm dependencies support offline build/test, scripts remain offline and restore re-provisions from the lockfile", { timeout: 180000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "zuse-dependencies-"));
  let first: DockerSandbox | undefined, restored: DockerSandbox | undefined;
  let agent: Awaited<ReturnType<typeof createMinimalAgent>> | undefined;
  const model = createServer(async (request, response) => {
    for await (const _ of request) { /* consume */ }
    const tool = step++ === 0 ? { name: "installDependencies", arguments: {} }
      : step === 2 ? { name: "exec_command", arguments: { cmd: "npm run build && npm test" } } : undefined;
    const delta = tool ? { role: "assistant", tool_calls: [{ index: 0, id: `dependency-call-${step}`, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.arguments) } }] }
      : { role: "assistant", content: "The real offline build and test passed." };
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({ id: "dependencies", model: "test", choices: [{ index: 0, delta, finish_reason: tool ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  let step = 0;
  try {
    const manifest = JSON.stringify({ name: "dependency-fixture", version: "1.0.0", private: true, dependencies: { "is-number": "7.0.0" }, scripts: {
      postinstall: "node lifecycle.cjs", build: "node build.cjs", test: "node test.cjs" } }, null, 2);
    await writeFile(join(root, "package.json"), manifest);
    await writeFile(join(root, ".npmrc"), "registry=http://127.0.0.1:1\n//registry.npmjs.org/:_authToken=source-token-must-not-enter-downloader\n");
    await writeFile(join(root, "lifecycle.cjs"), "const fs=require('fs');fs.writeFileSync('lifecycle.json',JSON.stringify({routes:fs.readFileSync('/proc/net/route','utf8').trim().split('\\n').length,key:process.env.ZUSE_API_KEY??null,source:fs.existsSync('test.cjs')}));");
    await writeFile(join(root, "build.cjs"), "const fs=require('fs');fs.mkdirSync('dist',{recursive:true});fs.mkdirSync('.next/cache',{recursive:true});fs.writeFileSync('.next/cache/probe','cache');fs.writeFileSync('dist/result.json',JSON.stringify({number:require('is-number')('42')}));");
    await writeFile(join(root, "test.cjs"), "const assert=require('assert/strict');assert.equal(require('./dist/result.json').number,true);const lifecycle=require('./lifecycle.json');assert.equal(lifecycle.routes,1);assert.equal(lifecycle.key,null);assert.equal(lifecycle.source,true);console.log('offline-build-and-test-passed');");
    first = await DockerSandbox.create(root);
    model.listen(0, "127.0.0.1"); await once(model, "listening");
    const address = model.address(); assert.ok(address && typeof address !== "string");
    agent = await createMinimalAgent({ apiKey: "model-key-must-stay-outside", model: "test", baseUrl: `http://127.0.0.1:${address.port}/v1`, contextWindow: 32768, maxTokens: 4096 }, root,
      { tools: first.toolDefinitions(), toolWorkspace: "/workspace" });
    const events: AgentEvent[] = [];
    assert.equal(await agent.prompt("Install dependencies, build the app and run its tests.", (event) => events.push(event)), "completed", JSON.stringify(events));
    const completed = events.filter((event) => event.type === "tool.completed");
    assert.deepEqual(completed.map((event) => event.name), ["installDependencies", "exec_command"]);
    assert.ok(completed.every((event) => !event.isError), JSON.stringify(completed));
    assert.match(JSON.stringify(completed), /offline-build-and-test-passed/);
    assert.doesNotMatch(JSON.stringify(events), /Transferring dependencies/);
    assert.match(JSON.stringify(events), /directly into \/workspace\/node_modules/);
    const cached = await first.execute("installDependencies", {});
    assert.deepEqual(cached.details, { reused: true }, text(cached));
    assert.equal((await dockerCommand(["inspect", "--format", "{{.HostConfig.NetworkMode}}", first.name])).trim(), "none");
    agent.dispose(); agent = undefined;
    assert.equal(await dockerCommand(["exec", first.name, "cat", "/workspace/package.json"]), manifest);
    const archive = join(root, "checkpoint.tar"); await first.checkpoint(archive);
    const names = JSON.parse(await dockerCommand(["inspect", first.name]))[0].Mounts.filter((m: { Type: string }) => m.Type === "volume").map((m: { Name: string }) => m.Name);
    await first.dispose(); first = undefined;
    for (const name of names) await assert.rejects(dockerCommand(["volume", "inspect", name]), /no such volume/i);
    restored = await DockerSandbox.create(undefined, { archive });
    assert.match(text(await restored.execute("exec_command", { cmd: "test ! -e node_modules/is-number && test ! -e .next/cache/probe && test -f package-lock.json && test -f dist/result.json && echo source-restored-without-dependency-cache" })), /source-restored-without-dependency-cache/);
    const originalLockfile = await dockerCommand(["exec", restored.name, "cat", "/workspace/package-lock.json"]);
    const reinstalled = await restored.execute("installDependencies", {});
    assert.ok(!reinstalled.isError, text(reinstalled));
    assert.equal(await dockerCommand(["exec", restored.name, "cat", "/workspace/package-lock.json"]), originalLockfile, "npm ci must preserve the lockfile bytes");
    assert.match(text(await restored.execute("exec_command", { cmd: "npm run build && npm test" })), /offline-build-and-test-passed/);
    const changed = { ...JSON.parse(manifest), devDependencies: { "is-odd": "3.0.1" } };
    await restored.execute("write", { path: "package.json", content: JSON.stringify(changed) });
    const updated = await restored.execute("installDependencies", { updateLockfile: true });
    assert.ok(!updated.isError, text(updated));
    const updatedLock = JSON.parse(await dockerCommand(["exec", restored.name, "cat", "/workspace/package-lock.json"]));
    assert.equal(updatedLock.packages["node_modules/is-number"].version, "7.0.0");
    assert.equal(updatedLock.packages["node_modules/is-odd"].version, "3.0.1");
    assert.equal(await readFile(join(root, "package.json"), "utf8"), manifest, "host source must stay unchanged");
  } finally {
    agent?.dispose(); await first?.dispose(); await restored?.dispose();
    model.closeAllConnections(); await new Promise<void>((accept) => model.close(() => accept()));
    await rm(root, { recursive: true, force: true });
  }
});

test("offline policy cannot fall back to the standalone installer or stop active shells", { timeout: 30000 }, async () => {
  const sandbox = await DockerSandbox.create(undefined, { empty: true });
  try {
    await sandbox.execute("write", { path: "package.json", content: '{"name":"offline","dependencies":{"is-number":"7.0.0"}}' });
    const shell = await sandbox.execute("exec_command", { cmd: "read value; echo kept-$value", yield_time_ms: 100 });
    const tools = sandbox.toolDefinitions({ hosts: [], async get() { throw new Error("Unexpected network access."); } });
    const install = tools.find(tool => tool.name === "installDependencies")!;
    const result = await install.execute("offline", {}, undefined, undefined, null!);
    assert.equal(result.isError, true);
    assert.match(text(result), /disabled by the workspace network policy/);
    const reply = await sandbox.execute("write_stdin", { ...shell.details as object, chars: "open\n" });
    assert.match(text(reply), /kept-open/);
  } finally { await sandbox.dispose(); }
});

test("cancelling a direct install closes the proxy and preserves source manifests", { timeout: 30000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "zuse-dependency-cancel-"));
  let sandbox: DockerSandbox | undefined;
  try {
    const manifest = JSON.stringify({ name: "cancel-fixture", version: "1.0.0", dependencies: { "is-number": "7.0.0" } });
    await writeFile(join(root, "package.json"), manifest);
    sandbox = await DockerSandbox.create(root);
    const controller = new AbortController();
    const result = await sandbox.execute("installDependencies", {}, controller.signal, (update) => {
      if (text(update).includes("Downloading npm dependencies")) controller.abort();
    });
    assert.equal(result.isError, true);
    assert.doesNotMatch(text(result), /removal .*already in progress/i);
    assert.equal(await dockerCommand(["exec", sandbox.name, "cat", "/workspace/package.json"]), manifest);
    assert.doesNotMatch(await dockerCommand(["top", sandbox.name]), /egress\.ts|npm install/);
    const removal = sandbox.dispose();
    assert.equal(sandbox.dispose(), removal);
    await removal;
  } finally { await sandbox?.dispose(); await rm(root, { recursive: true, force: true }); }
});

test("preview preflight preserves active shells and reports an unsuccessful lifecycle rebuild", { timeout: 90000 }, async () => {
  const sandbox = await DockerSandbox.create(undefined, { empty: true });
  try {
    const args = { command: "npm run dev", url: "http://localhost:3000/" };
    const content = JSON.stringify({ name: "preview-check", dependencies: { "is-number": "7.0.0" },
      scripts: { dev: "is-number", postinstall: "echo intentional-rebuild-failure >&2; exit 1" } });
    await sandbox.execute("write", { path: "package.json", content });
    const shell = await sandbox.execute("exec_command", { cmd: "read input; echo shell-$input", yield_time_ms: 100 });
    await assert.rejects(sandbox.execute("browser_open", args), /Finish active shell sessions/);
    const done = await sandbox.execute("write_stdin", { ...shell.details as object, chars: "retained\n" });
    assert.match(text(done), /shell-retained/);
    const result = await sandbox.execute("browser_open", args).then(text, error => String(error));
    assert.match(result, /intentional-rebuild-failure/);
    assert.doesNotMatch(result, /Public npm dependencies installed|ERR_CONNECTION_REFUSED/);
  } finally { await sandbox.dispose(); }
});
