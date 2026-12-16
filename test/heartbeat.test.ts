import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { monitorLease } from "../src/jobs/heartbeat.js";

function watch(t: TestContext, renew: Parameters<typeof monitorLease>[0]["renew"]) {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const notices: string[] = [], losses: string[] = [];
  const cancel = t.mock.fn();
  let owns = true;
  const stop = monitorLease({
    claimedAt: performance.now(), leaseMs: 5000, renew, cancel,
    assertOwned: () => { if (!owns) throw new Error("lock lost"); },
    notice: message => notices.push(message), lose: reason => losses.push(reason),
  });
  t.after(stop);
  return { notices, losses, cancel, stop, disconnect: () => { owns = false; },
    tick: async (ms = 500) => { t.mock.timers.tick(ms); await Promise.resolve(); } };
}

test("a temporary renewal failure recovers and user cancellation is still delivered", async t => {
  let calls = 0;
  const h = watch(t, async () => {
    if (++calls === 1) throw new Error("Query read timeout: secret connection details");
    return { cancel_requested: true };
  });
  await h.tick();
  assert.equal(h.cancel.mock.callCount(), 0);
  await h.tick();
  assert.deepEqual(h.losses, []);
  assert.equal(h.cancel.mock.callCount(), 1);
  assert.match(h.notices.join(" "), /database timeout.*recovered/);
  assert.doesNotMatch(h.notices.join(" "), /secret/);
  h.stop();
  await h.tick(6000);
  assert.equal(calls, 2);
});

test("a rejected lease is terminal and cannot be renewed again during cleanup", async t => {
  const renew = t.mock.fn(async () => undefined);
  const h = watch(t, renew);
  await h.tick();
  await h.tick(6000);
  assert.equal(renew.mock.callCount(), 1);
  assert.match(h.losses.join(" "), /rejected/);
});

test("a stuck renewal cannot outlive the last confirmed lease or revive it", async t => {
  let resolve!: (value: { cancel_requested: boolean }) => void;
  const renewal = new Promise<{ cancel_requested: boolean }>(accept => { resolve = accept; });
  const renew = t.mock.fn(() => renewal);
  const h = watch(t, renew);
  await h.tick();
  await h.tick(5000);
  assert.equal(renew.mock.callCount(), 1);
  assert.match(h.losses.join(" "), /deadline/);
  resolve({ cancel_requested: true });
  await h.tick();
  assert.equal(h.cancel.mock.callCount(), 0);
});

test("loss of the session lock is final even with a pending heartbeat", async t => {
  const h = watch(t, () => new Promise(() => {}));
  await h.tick();
  h.disconnect();
  await h.tick();
  assert.match(h.losses.join(" "), /lock/);
});

test("permanent database errors fail closed without leaking driver details", async t => {
  const h = watch(t, async () => { throw Object.assign(new Error("sensitive"), { code: "42501" }); });
  await h.tick();
  assert.match(h.losses.join(" "), /42501/);
  assert.doesNotMatch(h.losses.join(" "), /sensitive/);
});
