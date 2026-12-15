// Tests real Docker tools, workspace isolation, resource limits, process cleanup and the external Pi agent.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createMinimalAgent } from "../../src/agent.js";
import { DockerSandbox } from "../../src/sandbox/docker.js";
import { buildReview } from "../../src/review/build.js";
import { dockerCommand } from "../../src/sandbox/process.js";
import type { AgentEvent } from "../../src/events.js";
import { WebService } from "../../src/web/service.js";
import { webSettings } from "../../src/web/config.js";
import { SafeHttp } from "../../src/web/http.js";

const text = (result: Awaited<ReturnType<DockerSandbox["execute"]>>) => result.content
  .flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "zuse-docker-test-"));
  await writeFile(join(directory, "sum.mjs"), "export const sum = (a, b) => a - b;\n");
  await writeFile(join(directory, "sum.test.mjs"), "import assert from 'node:assert/strict'; import {sum} from './sum.mjs'; assert.equal(sum(2,3),5); console.log('fixture passed');\n");
  await writeFile(join(directory, ".env"), "ZUSE_API_KEY=must-not-be-imported");
  return directory;
}

test("batched repository imports survive checkpoint, restore and review above 32 MiB", { timeout: 180000 }, async () => {
  const directory = await fixture();
  const archive = join(directory, "snapshot.tar");
  let sandbox: DockerSandbox | undefined;
  try {
    for (let i = 0; i < 3; i++) await writeFile(join(directory, i + ".bin"), Buffer.alloc(12 * 1024 ** 2, i));
    sandbox = await DockerSandbox.create(directory);
    await sandbox.checkpoint(archive);
    await sandbox.dispose();
    sandbox = await DockerSandbox.create(undefined, { archive });
    assert.match(text(await sandbox.execute("exec_command", { cmd: "wc -c *.bin" })), /37748736 total/);
    await sandbox.execute("write", { path: "change.txt", content: "new" });
    const latest = join(directory, "latest.tar");
    await sandbox.checkpoint(latest);
    const review = await buildReview(archive, latest);
    assert.deepEqual(review.files.map(file => file.path), ["change.txt"]);
  } finally { await sandbox?.dispose(); await rm(directory, { recursive: true, force: true }); }
});

test("shell gateway allows only approved GETs and keeps Docker offline", { timeout: 60000 }, async () => {
  const sandbox = await DockerSandbox.create(undefined, { empty: true });
  const calls: string[] = [];
  const http = new SafeHttp([], async () => [{ address: "8.8.8.8", family: 4 }], async url => {
    calls.push(url.href);
    return { status: 200, headers: {}, body: "", bytes: Buffer.from([0, 255, 42]) };
  });
  const web = new WebService(webSettings({ ZUSE_SANDBOX_HTTPS_HOSTS: "docs.example" }), http);
  try {
    const tools = sandbox.toolDefinitions({ hosts: web.settings.sandboxHosts, get: web.sandboxGet.bind(web) });
    const exec = tools.find(tool => tool.name === "exec_command")!;
    const result = await exec.execute("test", { cmd: `
      set -eu
      test "$(curl -fsS https://docs.example/test | base64)" = AP8q
      test "$(curl -s -o /dev/null -w '%{http_code}' -X POST https://docs.example/test)" = 405
      test "$(curl -s -o /dev/null -w '%{http_connect}' https://bad.example/ || true)" = 403
      test "$(curl -s -o /dev/null -w '%{http_connect}' https://docs.example:8443/ || true)" = 403
      node --input-type=module -e '
      import assert from "node:assert/strict";
      const get = (path, method = "GET") => fetch(process.env.ZUSE_HTTPS + "/" + path, { method });
      assert.equal((await get("docs.example/test", "POST")).status, 405);
      assert.equal((await get("bad.example/test")).status, 403);
      assert.equal((await get("169.254.169.254/latest")).status, 403);
      const res = await get("docs.example/test");
      assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], [0,255,42]);
    '` }, undefined, undefined, null!);
    assert.deepEqual(result.details, { exit_code: 0 }, text(result));
    assert.deepEqual(calls, ["https://docs.example/test", "https://docs.example/test"]);
    assert.equal((await dockerCommand(["inspect", "--format", "{{.HostConfig.NetworkMode}}", sandbox.name])).trim(), "none");
    const offline = await sandbox.execute("exec_command", { cmd: 'test -z "$ZUSE_HTTPS$HTTPS_PROXY$https_proxy"' });
    assert.deepEqual(offline.details, { exit_code: 0 });
  } finally { await sandbox.dispose(); }
});

test("preinstalled toolchains run offline in the coding sandbox", { timeout: 90000 }, async () => {
  const sandbox = await DockerSandbox.create(undefined, { empty: true });
  try {
    const result = await sandbox.execute("exec_command", { yield_time_ms: 60000, cmd: `
      set -eu
      node -e 'console.log("node")'
      python3 -c 'print("python")'
      echo 'int main(void) { return 0; }' > main.c
      gcc main.c -o c-app
      ./c-app
      g++ main.c -o cpp-app
      ./cpp-app
      echo 'class Main { public static void main(String[] args) { System.out.println("java"); } }' > Main.java
      javac Main.java
      java Main
      cargo new --vcs none rust_app
      cargo run --offline --manifest-path rust_app/Cargo.toml
      dotnet new console -o cs_app --no-restore
      dotnet run --project cs_app
      echo 'package main; import "fmt"; func main() { fmt.Println("go") }' > main.go
      go run main.go
    ` });
    assert.deepEqual(result.details, { exit_code: 0 }, text(result));
  } finally { await sandbox.dispose(); }
});

test("shell sessions yield, poll only new output, support stdin and stop independently", { timeout: 90000 }, async () => {
  const directory = await fixture();
  const sandbox = await DockerSandbox.create(directory);
  try {
    const names = sandbox.toolDefinitions().map(t => t.name);
    assert.deepEqual(names.filter(n => /^(bash|process_|exec_command|write_stdin)/.test(n)), ["exec_command", "write_stdin"]);
    const run = (cmd: string, tty = false) => sandbox.execute("exec_command", { cmd, yield_time_ms: 300, tty });
    const send = (session_id: number, chars = "") => sandbox.execute("write_stdin", { session_id, chars, yield_time_ms: 500 });
    const first = await run("printf '%020000d' 0; echo ready; read line; echo received-$line; exit 7");
    const id = (first.details as { session_id: number }).session_id;
    assert.ok(Number.isInteger(id));
    assert.match(text(first), /truncated.*[\s\S]*ready/);
    assert.ok(text(first).length < 16100);
    assert.doesNotMatch(text(await send(id)), /ready/);
    const other = await run("test -t 0 && echo terminal; read reply; echo answer-$reply", true);
    const ttyId = (other.details as { session_id: number }).session_id;
    assert.match(text(other), /terminal/);
    const third = await run("sleep 60");
    const thirdId = (third.details as { session_id: number }).session_id;
    await assert.rejects(run("true"), /open session/);
    const reads = await Promise.all(["sum.mjs", "sum.test.mjs"].map(path => sandbox.execute("read", { path })));
    assert.match(text(reads[0]!), /a - b/);
    assert.match(text(reads[1]!), /fixture passed/);
    assert.deepEqual((await send(thirdId, "\u0003")).details, { exit_code: 130 });
    await assert.rejects(send(thirdId), /expired/);
    const end = await send(id, "hello\n");
    assert.match(text(end), /received-hello/);
    assert.deepEqual(end.details, { exit_code: 7 });
    assert.equal(end.isError, true);
    const reply = await send(ttyId, "yes\n");
    assert.match(text(reply), /answer-yes/);
    assert.deepEqual(reply.details, { exit_code: 0 });
    assert.deepEqual(sandbox.shellIds, []);
  } finally { await sandbox.dispose(); await rm(directory, { recursive: true, force: true }); }
});

test("a yielded server stays reachable until interrupted and pipe input supports EOF", { timeout: 60000 }, async () => {
  const directory = await fixture();
  const sandbox = await DockerSandbox.create(directory);
  try {
    const start = async (cmd: string) => {
      const result = await sandbox.execute("exec_command", { cmd, yield_time_ms: 500 });
      return (result.details as { session_id: number }).session_id;
    };
    const session_id = await start("python3 -u -m http.server 8123 --bind 127.0.0.1");
    const probe = () => sandbox.execute("exec_command", { cmd: "python3 -c 'import socket; socket.create_connection((\"127.0.0.1\",8123),2)'" });
    assert.deepEqual((await probe()).details, { exit_code: 0 });
    await sandbox.execute("write_stdin", { session_id, chars: "\u0003" });
    assert.match(text(await probe()), /Connection refused/);
    const pipe = await start("wc -c");
    await sandbox.execute("write_stdin", { session_id: pipe, chars: "abc", yield_time_ms: 0 });
    const final = await sandbox.execute("write_stdin", { session_id: pipe, chars: "\u0004" });
    assert.deepEqual(final.details, { exit_code: 0 });
    assert.match(text(final), /\n3\s*$/);
  } finally { await sandbox.dispose(); await rm(directory, { recursive: true, force: true }); }
});

test("browser actions survive checkpoints, capture errors and images, and survive edits and shell tools", { timeout: 90000 }, async () => {
  const directory = await fixture();
  await writeFile(join(directory, "index.html"), `<label>Name<input></label><button>Save</button>
    <script>document.querySelector("button").onclick = () => {
      document.body.append("Saved " + document.querySelector("input").value);
      console.warn("clicked"); throw new Error("test error");
    }</script>`);
  const sandbox = await DockerSandbox.create(directory);
  try {
    await assert.rejects(sandbox.execute("browser_open", { url: "https://example.com/" }), /localhost/);
    await sandbox.execute("browser_open", { url: "http://127.0.0.1:8080/" });
    const tree = text(await sandbox.execute("browser_snapshot", {}));
    const input = tree.match(/textbox "Name".*?ref=(\w+)/)?.[1];
    const button = tree.match(/button "Save".*?ref=(\w+)/)?.[1];
    assert.ok(input && button, tree);
    await sandbox.execute("browser_interact", { action: "fill", ref: input, value: "Ada" });
    await sandbox.checkpoint(join(directory, "saved.tar"));
    await sandbox.execute("browser_interact", { action: "click", ref: button });
    assert.match(text(await sandbox.execute("browser_snapshot", {})), /Saved Ada/);
    assert.match(text(await sandbox.execute("browser_console", {})), /clicked[\s\S]*test error/);
    const image = (await sandbox.execute("browser_screenshot", {})).content.find(part => part.type === "image");
    assert.ok(image && image.mimeType === "image/jpeg" && image.data.startsWith("/9j/"));
    await sandbox.execute("exec_command", { cmd: "echo done" });
    await sandbox.execute("write", { path: "other.txt", content: "ok" });
    assert.match(text(await sandbox.execute("browser_snapshot", {})), /Saved Ada/);
  } finally {
    await sandbox.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Pi tools act on independent Docker copies with resource and credential boundaries", { timeout: 90000 }, async () => {
  const directory = await fixture();
  const sandboxes: DockerSandbox[] = [];
  try {
    const first = await DockerSandbox.create(directory); sandboxes.push(first);
    const second = await DockerSandbox.create(directory); sandboxes.push(second);
    const info = JSON.parse(await dockerCommand(["inspect", first.name]))[0];
    assert.equal(info.Config.User, "1000:1000");
    assert.equal(info.HostConfig.ReadonlyRootfs, true);
    assert.equal(info.HostConfig.NetworkMode, "none");
    assert.equal(info.HostConfig.Memory, 4 * 1024 ** 3);
    assert.equal(info.HostConfig.MemorySwap, 4 * 1024 ** 3);
    assert.equal(info.HostConfig.NanoCpus, 2e9);
    assert.equal(info.HostConfig.PidsLimit, 256);
    assert.deepEqual(info.HostConfig.CapDrop, ["ALL"]);
    assert.ok(!info.Config.Env.some((value: string) => /API_KEY|TOKEN/.test(value)));
    assert.ok(!info.Mounts.some((mount: { Type: string }) => mount.Type === "bind"));
    assert.match(text(await first.execute("read", { path: "sum.mjs" })), /a - b/);
    await first.execute("edit", { path: "sum.mjs", edits: [{ oldText: "a - b", newText: "a + b" }] });
    await first.execute("write", { path: "new.txt", content: "sandbox-only" });
    assert.match(text(await first.execute("grep", { pattern: "sandbox-only", path: "/workspace" })), /new.txt/);
    assert.match(text(await first.execute("find", { pattern: "*.mjs" })), /sum.mjs/);
    assert.match(text(await first.execute("ls", {})), /new.txt/);
    assert.match(text(await first.execute("exec_command", { cmd: "node sum.test.mjs" })), /fixture passed/);
    const [changed, original] = await Promise.all([
      first.execute("read", { path: "sum.mjs" }), second.execute("read", { path: "sum.mjs" }),
    ]);
    assert.match(text(changed), /a \+ b/);
    assert.match(text(original), /a - b/);
    assert.match(await readFile(join(directory, "sum.mjs"), "utf8"), /a - b/);
    assert.match(text(await first.execute("exec_command", { cmd: "test ! -f .env && test ! -S /var/run/docker.sock && test -z \"$ZUSE_API_KEY\" && echo isolated" })), /isolated/);
    assert.match(text(await first.execute("exec_command", { cmd: "touch /opt/host-write" })), /Read-only file system|Permission denied/);
    assert.match(text(await first.execute("exec_command", {
      cmd: "dd if=/dev/zero of=/workspace/limit.bin bs=1M count=1025 status=none; code=$?; rm -f /workspace/limit.bin; exit $code",
    })), /No space left on device/);
    const names = sandboxes.map((sandbox) => sandbox.name);
    await Promise.all(sandboxes.map((sandbox) => sandbox.dispose()));
    for (const name of names) await assert.rejects(dockerCommand(["inspect", name]), /no such/i);
    await assert.rejects(first.execute("read", { path: join(directory, "sum.mjs") }), /unavailable/);
  } finally {
    await Promise.all(sandboxes.map((sandbox) => sandbox.dispose()));
    await rm(directory, { recursive: true, force: true });
  }
});

test("uncached npm installs fail promptly in the offline sandbox even behind tail", { timeout: 30000 }, async () => {
  const directory = await fixture();
  const sandbox = await DockerSandbox.create(directory);
  try {
    const started = Date.now();
    const result = await sandbox.execute("exec_command", { cmd: "npm install zuse-uncached-test-dependency --ignore-scripts --package-lock=false 2>&1 | tail -20" });
    assert.ok(Date.now() - started < 10000, "offline npm should not spend minutes retrying the registry");
    assert.match(text(result), /ENOTCACHED/);
    assert.match(text(result), /installDependencies tool/);
    assert.equal(result.isError, true, "a pipeline must not turn the dependency blocker into tool success");
    assert.match(text(await sandbox.execute("read", { path: "sum.mjs" })), /a - b/);
  } finally { await sandbox.dispose(); await rm(directory, { recursive: true, force: true }); }
});

test("cancellation and tool deadlines kill commands and leave the workspace usable", { timeout: 60000 }, async () => {
  const directory = await fixture();
  let sandbox: DockerSandbox | undefined;
  try {
    sandbox = await DockerSandbox.create(directory, { toolTimeoutMs: 5000 });
    const controller = new AbortController();
    let sawReady = false;
    await assert.rejects(sandbox.execute("exec_command", {
      cmd: "echo ready; (sleep 1; echo leaked > /workspace/leaked.txt) >/dev/null 2>&1 & sleep 30",
    }, controller.signal, (partial) => {
      if (text(partial).includes("ready")) { sawReady = true; controller.abort(); }
    }), /cancelled/);
    assert.ok(sawReady);
    await assert.rejects(sandbox.execute("exec_command", { cmd: "sleep 30" }), /timed out/);
    assert.match(text(await sandbox.execute("exec_command", { cmd: "test ! -f leaked.txt && echo clean" })), /clean/);
    // Detached children from successful commands must not persist either.
    await sandbox.execute("exec_command", { cmd: "(sleep 1; echo leaked > /workspace/leaked.txt) >/dev/null 2>&1 & echo background-started" });
    assert.match(text(await sandbox.execute("exec_command", { cmd: "sleep 1.2; test ! -f leaked.txt && echo clean" })), /clean/);
  } finally {
    await sandbox?.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

test("quiet commands run beyond the former default tool deadline until explicitly stopped", { timeout: 70000 }, async () => {
  const directory = await fixture();
  const sandbox = await DockerSandbox.create(directory);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let started = 0;
  try {
    await assert.rejects(sandbox.execute("exec_command", { cmd: "echo quiet-command-ready; sleep 60", yield_time_ms: 60000 }, controller.signal, (partial) => {
      if (!started && text(partial).includes("quiet-command-ready")) {
        started = Date.now(); timer = setTimeout(() => controller.abort(), 31000);
      }
    }), /cancelled/);
    assert.ok(started > 0 && Date.now() - started >= 30000);
    assert.match(text(await sandbox.execute("exec_command", { cmd: "echo workspace-still-usable" })), /workspace-still-usable/);
  } finally { clearTimeout(timer); await sandbox.dispose(); await rm(directory, { recursive: true, force: true }); }
});

test("real Pi agent outside Docker fixes and checks code inside Docker", { timeout: 60000 }, async () => {
  const directory = await fixture();
  let sandbox: DockerSandbox | undefined;
  let agent: Awaited<ReturnType<typeof createMinimalAgent>> | undefined;
  let step = 0;
  const response = (res: ServerResponse, tool?: { name: string; args: object }) => {
    const delta = tool ? { role: "assistant", tool_calls: [{ index: 0, id: `tool-${step}`,
      type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] }
      : { role: "assistant", content: "Checked the fix." };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ id: "reply", model: "test", choices: [{ index: 0, delta,
      finish_reason: tool ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
  };
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume request */ }
    switch (step++) {
      case 0: response(res, { name: "read", args: { path: "/workspace/sum.mjs" } }); break;
      case 1: response(res, { name: "edit", args: { path: "/workspace/sum.mjs", edits: [{ oldText: "a - b", newText: "a + b" }] } }); break;
      case 2: response(res, { name: "exec_command", args: { cmd: "node sum.test.mjs" } }); break;
      default: response(res);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address(); assert.ok(address && typeof address !== "string");
    sandbox = await DockerSandbox.create(directory);
    agent = await createMinimalAgent({ apiKey: "model-secret-stays-outside", model: "test",
      baseUrl: `http://127.0.0.1:${address.port}/v1`, contextWindow: 32768, maxTokens: 4096, timeoutMs: 30000,
    }, directory, { tools: sandbox.toolDefinitions(), toolWorkspace: "/workspace" });
    const events: AgentEvent[] = [];
    assert.equal(await agent.prompt("Fix sum, run the test", (event) => events.push(event)), "completed");
    const finished = events.filter((event) => event.type === "tool.completed");
    assert.deepEqual(finished.map((event) => event.name), ["read", "edit", "exec_command"]);
    assert.ok(finished.every((event) => !event.isError), JSON.stringify(finished));
    assert.ok(finished.some((event) => event.text.includes("fixture passed")));
    assert.match(await readFile(join(directory, "sum.mjs"), "utf8"), /a - b/);
    assert.match(text(await sandbox.execute("read", { path: "sum.mjs" })), /a \+ b/);
  } finally {
    agent?.dispose();
    await sandbox?.dispose();
    const closed = new Promise<void>((accept, reject) => server.close((error) => error ? reject(error) : accept()));
    server.closeAllConnections();
    await closed;
    await rm(directory, { recursive: true, force: true });
  }
});
