// Rehearse the release with disposable infrastructure, never the developer's Compose project.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseEnv } from "node:util";
import { randomUUID } from "node:crypto";

const dir = mkdtempSync(resolve("dist", "vm-test-"));
const project = "zuse-check-" + randomUUID();
const config = resolve(dir, "private.env");
const env = { ...process.env, ZUSE_HOST_CONFIG: config, ZUSE_COMPOSE_PROJECT: project };
const opts = { cwd: dir, env, stdio: "inherit" };
const run = (cmd, ...args) => execFileSync(cmd, args, opts);
const host = (...args) => run(process.execPath, "deploy/host.mjs", ...args);
const children = new Set();
function start(service) {
  const child = spawn(process.execPath, ["deploy/host.mjs", service], opts);
  children.add(child);
  child.once("exit", () => children.delete(child));
  return child;
}
async function stop(child) {
  if (!children.has(child)) return;
  const done = once(child, "exit");
  child.kill();
  await done;
}
const base = "http://127.0.0.1:13001";
async function ready() {
  for (let n = 0; n < 60; n++) {
    assert.equal(children.size, 2, "API or worker stopped unexpectedly");
    const res = await fetch(base + "/readyz", { signal: AbortSignal.timeout(4000) }).catch(() => null);
    if (res?.ok) return;
    await delay(1000);
  }
  throw Error("Readiness timed out");
}

let settings;
try {
  run("tar", "-xzf", resolve("dist/zuse-host.tar.gz"));
  host("init");
  const before = readFileSync(config, "utf8");
  const fails = (action) => assert.throws(() => execFileSync(process.execPath,
    ["deploy/host.mjs", action], { ...opts, stdio: "ignore" }));
  fails("init");
  assert.equal(readFileSync(config, "utf8"), before);
  fails("check");
  appendFileSync(config, "ZUSE_MODEL=fixture\nZUSE_API_KEY=unused\nZUSE_BASE_URL=http://127.0.0.1:1/v1\n");
  host("check");
  settings = parseEnv(readFileSync(config, "utf8"));
  host("prepare");
  start("api");
  const worker = start("worker");
  await ready();
  host("status");
  const html = await (await fetch(base)).text();
  assert.match(html, /<title>Zuse Code/);
  for (const [,path] of html.matchAll(/(?:href|src)="(\/assets\/[^"]+)"/g))
    assert.equal((await fetch(base + path)).status, 200, path);
  assert.equal((await fetch(base + "/sessions")).status, 401);
  const headers = { authorization: "Bearer " + settings.ZUSE_API_TOKEN };
  const created = await fetch(base + "/sessions", { method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ workspace: "fixture", title: "Private smoke" }) });
  assert.ok(created.ok, "Fixture creation returned " + created.status);
  const session = await created.json();
  assert.ok(session.id);
  await stop(worker);
  // A stopped worker's Redis heartbeat can remain valid for 15 seconds.
  await delay(16000);
  assert.equal((await fetch(base + "/readyz")).status, 503);
  start("worker");
  await ready();
  const saved = await fetch(base + "/sessions/" + session.id, { headers });
  assert.equal(saved.status, 200);
  assert.ok((await saved.json()).checkpoint_id);
  console.log("PASS: private config, UI, auth, checkout, checkpoint and worker restart.");
} finally {
  await Promise.all([...children].map(stop));
  try {
    if (settings) execFileSync("docker", ["compose", "-p", project, "-f", "compose.yaml", "-f", "deploy/compose.yaml",
      "down", "--volumes"], { ...opts, env: { ...env, ...settings } });
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
