import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message } from "@earendil-works/pi-ai";
import { SessionManager, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { ContextManager } from "../src/context/manager.js";
import { TaskMemory } from "../src/context/memory.js";
import { ToolOutput } from "../src/context/output.js";
import { ProjectContext } from "../src/context/project.js";

const config = { contextWindow: 32768, maxTokens: 4096, apiKey: "test", model: "test", baseUrl: "http://localhost" };
const manager = () => SessionManager.inMemory(process.cwd());
const run = (tool: ToolDefinition, args: object) => tool.execute("call", args, undefined, undefined,
  {} as Parameters<ToolDefinition["execute"]>[4]);
const text = (r: Awaited<ReturnType<ToolDefinition["execute"]>>) => r.content.map(c => c.type === "text" ? c.text : "").join("");

test("scoped rules follow file access, ignore invalid patterns and never escape the root", async () => {
  const reads: string[][] = [];
  const rules = [".zuse/rules/js.md", ".zuse/rules/unscoped.md"];
  const project = new ProjectContext(async (files, root) => {
    reads.push(files);
    return { names: ["tsconfig.json", "pnpm-lock.yaml"], rules,
      files: root ? { [rules[0]!]: "---\npaths: src/**/*.ts, tests/*.ts\n---\nprivate scoped rule",
        [rules[1]!]: "unscoped", "package.json": '{"scripts":{"test":"never echo this"}}' }
        : Object.fromEntries(files.map(path => [path, path === rules[0] ? "private scoped rule" : "nested"])) };
  });
  await project.start();
  assert.match(JSON.stringify(project.describe()), /pnpm run test/);
  assert.doesNotMatch(JSON.stringify(project.describe()), /private scoped rule|never echo this|unscoped|nested/);
  await project.focus("../../etc/config");
  assert.equal(reads.length, 1);
  await project.focus("src/index.js");
  assert.deepEqual(reads[1], ["src/ZUSE.md"]);
  await project.focus("/workspace/src/a.ts");
  assert.deepEqual(reads[2], [rules[0]]);
  assert.match(JSON.stringify(project.describe()), /private scoped rule/);
});

test("saved output pages recover omitted text, reject task entries and deduplicate long results", async () => {
  const session = manager();
  const output = new ToolOutput(session, 512);
  const original = "a".repeat(900) + "\nMIDDLE\nerror 17\n" + "b".repeat(900);
  const wrapped = output.wrap({ ...output.tool(), name: "read", execute: async () =>
    ({ content: [{ type: "text", text: original }], details: {} }) });
  const preview = text(await run(wrapped, {}));
  assert.match(preview, /error 17/);
  assert.doesNotMatch(preview, /MIDDLE/);
  const id = /readOutput id=(\w+)/.exec(preview)![1];
  assert.match(text(await run(wrapped, {})), /Identical output/);
  assert.match(text(await run(output.tool(), { id, offset: 850 })), /MIDDLE/);
  const other = session.appendCustomEntry("other", "private data");
  await assert.rejects(run(output.tool(), { id: other }), /No saved output/);
});

test("memory survives a compacted projection and a branch restore without copying later work", async () => {
  const session = manager();
  const ctx = new ContextManager(session, config, new Set(["browser_open"]));
  await ctx.begin("Build UI");
  await run(ctx.memory.tool(), { constraints: "preserve checkout", pending: "verify button" });
  ctx.observe("edit", { path: "src/form.tsx" }, {}, false);
  ctx.observe("downloadAsset", { file: "logo.png" }, {}, false);
  ctx.observe("exec_command", { cmd: "npm test" }, { details: { exit_code: 1 } }, true);
  const saved = session.getLeafId()!;
  const messages: Message[] = [{ role: "system", content: "system", timestamp: 1 }, { role: "user", content: "summary only", timestamp: 2 }];
  const input = await ctx.projectMessages(messages);
  assert.equal(messages.length, 2);
  assert.match(JSON.stringify(input[0]), /browser_snapshot/);
  assert.doesNotMatch(JSON.stringify(input[0]), /preserve checkout/);
  for (const expected of ["preserve checkout", "form.tsx", "logo.png", "exit 1"]) assert.ok(JSON.stringify(input[1]).includes(expected));
  const stats = session.getLeafEntry();
  assert.equal(stats?.type, "custom");
  assert.doesNotMatch(JSON.stringify(stats), /checkout|form.tsx/);
  await run(ctx.memory.tool(), { newTask: true, goal: "new work" });
  assert.doesNotMatch(JSON.stringify(ctx.memory.describe()), /checkout/);
  session.branch(saved);
  const restored = new TaskMemory(session);
  assert.match(JSON.stringify(restored.describe()), /preserve checkout/);
  assert.doesNotMatch(JSON.stringify(restored.describe()), /new work/);
});

test("budget trimming preserves tool pairs, recent evidence and original history", async () => {
  const ctx = new ContextManager(manager(), config, new Set());
  await ctx.begin("Review");
  const call = { role: "assistant", content: [], timestamp: 0 } as unknown as Message;
  const result: Message = { role: "toolResult", toolCallId: "a", toolName: "read", content: [{ type: "text", text: "x".repeat(30000) }], isError: false, timestamp: 1 };
  const projected = await ctx.projectMessages([call, result, call, { ...result, toolCallId: "b", content: [{ type: "text", text: "recent" }] }]);
  assert.equal(projected.filter(m => m.role === "toolResult").length, 2);
  assert.match(JSON.stringify(projected.at(-1)), /recent/);
  assert.ok(JSON.stringify(projected).length < 4000);
  assert.ok(JSON.stringify(result).length > 30000);
});
