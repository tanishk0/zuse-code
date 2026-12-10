import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RequestLimiter } from "../src/evals/rate-limit.js";

test("request admission respects one shared rolling window across restarted instances", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zuse-rate-"));
  try {
    const path = join(directory, "provider.json");
    const first = new RequestLimiter(path, 2, 200);
    await Promise.all([first.acquire(), first.acquire()]);
    const previous = JSON.parse(await readFile(path, "utf8"));
    const restarted = new RequestLimiter(path, 2, 200);
    await restarted.acquire();
    const state = JSON.parse(await readFile(path, "utf8"));
    assert.ok(state.starts.length <= 2);
    assert.ok(state.starts.at(-1) >= previous.starts[0] + 200, "a new instance must retain earlier requests");
    assert.ok(state.starts.at(-1) - state.starts[0] < 200);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("rate-limited admission is cancellable without consuming another request", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zuse-rate-"));
  try {
    const path = join(directory, "provider.json");
    const limiter = new RequestLimiter(path, 1);
    await limiter.acquire();
    const signal = AbortSignal.timeout(50);
    await assert.rejects(limiter.acquire(signal), { name: "AbortError" });
    assert.equal(JSON.parse(await readFile(path, "utf8")).starts.length, 1);
    assert.throws(() => new RequestLimiter(path, 40), /provider cap/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("Retry-After delays subsequent admissions across tasks", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zuse-rate-"));
  try {
    const path = join(directory, "provider.json");
    const limiter = new RequestLimiter(path);
    await limiter.acquire();
    await limiter.defer("0.2");
    const before = Date.now();
    await new RequestLimiter(path).acquire();
    assert.ok(Date.now() - before >= 150);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("provider cooldown handles HTTP dates and missing Retry-After", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zuse-rate-"));
  try {
    const path = join(directory, "provider.json");
    const limiter = new RequestLimiter(path);
    await limiter.acquire();
    const retryAt = new Date(Date.now() + 10_000).toUTCString();
    await limiter.defer(retryAt);
    assert.equal(JSON.parse(await readFile(path, "utf8")).blockedUntil, Date.parse(retryAt));
    const before = Date.now();
    await limiter.defer(null);
    assert.ok(JSON.parse(await readFile(path, "utf8")).blockedUntil >= before + 60_000);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
