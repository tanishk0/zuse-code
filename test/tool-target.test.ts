import { test } from "node:test";
import assert from "node:assert/strict";
import { toolTarget } from "../src/events.js";

test("activity targets include paths, searches and safe command summaries", () => {
  assert.equal(toolTarget("read", { path: "/workspace/src/app/page.tsx" }), "src/app/page.tsx");
  assert.equal(toolTarget("grep", { pattern: "PrivacyBadge", path: "src/" }), "PrivacyBadge in src/");
  assert.equal(toolTarget("edit", { path: "src/a.ts", newText: "secret" }), "src/a.ts");
  assert.equal(toolTarget("exec_command", { cmd: "playwright screenshot http://localhost:3000 landing.png" }), "playwright screenshot landing.png");
  assert.equal(toolTarget("exec_command", { cmd: "npm run build && echo hidden" }), "npm run build");
  assert.equal(toolTarget("bash", { command: "echo hidden" }), undefined);
  assert.equal(toolTarget("write_stdin", { chars: "hidden" }), undefined);
  assert.equal(toolTarget("browser_open", { url: "http://localhost:3000/merge?private=hidden" }), "/merge");
});
