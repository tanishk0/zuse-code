import assert from "node:assert/strict";
import { test } from "node:test";
import { RepeatedToolGuard } from "../src/tools/repetition.js";

const offline = "ENOTCACHED\nSandbox capability: networking is disabled.";

function install(guard: RepeatedToolGuard, flag: string, text = offline) {
  return guard.observe("bash", { command: `npm install ${flag}` }, {
    content: [{ type: "text", text }],
  }, true);
}

test("three offline attempts count across changed flags and successful inspections", () => {
  const guard = new RepeatedToolGuard();
  assert.equal(install(guard, "--offline"), undefined);
  guard.observe("read", {}, {}, false);
  assert.equal(install(guard, "--prefer-offline"), undefined);
  guard.observe("ls", {}, {}, false);
  assert.equal(install(guard, "--no-audit"), "offline-install");
});

test("shell startup errors and partial diagnostics do not count as offline attempts", () => {
  const guard = new RepeatedToolGuard();
  for (const text of ["Command exited with code 3221225794", "ENOTCACHED", "Sandbox capability:"]) {
    assert.equal(install(guard, "", text), undefined);
  }
  assert.equal(install(guard, "--offline"), undefined);
  assert.equal(install(guard, "--no-audit"), undefined);
});

test("successful provisioning resets the offline counter", () => {
  const guard = new RepeatedToolGuard();
  install(guard, "--offline");
  install(guard, "--no-audit");
  guard.observe("installDependencies", {}, {}, false);
  assert.equal(install(guard, "--offline"), undefined);
  assert.equal(install(guard, "--no-audit"), undefined);
  assert.equal(install(guard, "--prefer-offline"), "offline-install");
});

test("an intervening success breaks a streak of identical failures", () => {
  const guard = new RepeatedToolGuard();
  const fail = () => guard.observe("read", { path: "missing" }, "File missing", true);
  fail();
  fail();
  guard.observe("read", { path: "present" }, "OK", false);
  assert.equal(fail(), undefined);
  assert.equal(fail(), undefined);
  assert.equal(fail(), "identical-failure");
});
