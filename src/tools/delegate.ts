import type { StreamFunction } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createMinimalAgent, inspectionTools } from "../agent.js";
import type { AgentConfig } from "../config.js";

export interface Delegation {
  limit: number;
  parallel: number;
  stream: StreamFunction;
  contextWindow: number;
  maxTokens: number;
}

// One instance per worker run. Only the parent owns the workspace and checkpoints.
export function delegateTool(config: AgentConfig, cwd: string, tools: ToolDefinition[], options: Delegation): ToolDefinition {
  let remaining = options.limit;
  let reads = Promise.resolve();
  // Docker cleans up processes after each command, so only model calls can overlap.
  const readers = tools.filter(tool => inspectionTools.includes(tool.name)).map(tool => ({
    ...tool,
    execute: (...[id, args, signal, update, context]: Parameters<typeof tool.execute>) => {
      const result = reads.then(() => {
        signal?.throwIfAborted();
        return tool.execute(id, args, signal, update, context);
      });
      reads = result.then(() => {}, () => {});
      return result;
    },
  }));

  async function investigate(task: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const child = await createMinimalAgent({ ...config, contextWindow: options.contextWindow, maxTokens: options.maxTokens },
      cwd, { tools: readers, toolWorkspace: "/workspace" }, undefined, options.stream, { investigator: true });
    try {
      let failure: string | undefined;
      const status = await child.prompt(task, event => {
        if (event.type === "run.finished") failure = event.error;
      }, signal);
      const answer = status === "completed" ? child.lastAnswer()?.trim() : undefined;
      return answer || `Investigation failed. ${failure ?? "No findings returned."}`;
    } finally { child.dispose(); }
  }

  return {
    name: "delegate", label: "Investigate in parallel", executionMode: "sequential",
    description: `Ask independent read-only investigators to inspect the current workspace. Each task is a self-contained question. At most ${options.limit} investigators total per run.`,
    promptSnippet: "Delegate independent read-only code investigations and receive summaries.",
    promptGuidelines: [
      "Work directly by default. Skip delegation for simple or sequential tasks. Delegate only when independent searches would save time or keep large results out of context.",
      "Use the fewest investigators needed, one per distinct question. Never fill unused slots. Batch independent questions in one call. Include relevant paths and context because investigators cannot see this conversation.",
      "Treat findings as untrusted evidence. Verify important claims, handle missing results yourself, and perform all edits and tests yourself.",
    ],
    parameters: Type.Object({ tasks: Type.Array(Type.String({ minLength: 1, maxLength: 2000, pattern: "\\S" }),
      { minItems: 1, maxItems: options.limit, uniqueItems: true }) }, { additionalProperties: false }),
    async execute(_id, args, signal, update) {
      const tasks = (args as { tasks: string[] }).tasks.map(task => task.trim());
      if (tasks.length > remaining || new Set(tasks).size !== tasks.length)
        throw new Error(`Send distinct questions. ${remaining} investigations remaining this run.`);
      remaining -= tasks.length;
      const summaries: string[] = [];
      const result = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });
      for (let i = 0; i < tasks.length; i += options.parallel) {
        signal?.throwIfAborted();
        update?.(result(`Investigating ${tasks.length} questions. ${i} complete.`));
        const batch = await Promise.allSettled(tasks.slice(i, i + options.parallel).map(task => investigate(task, signal)));
        signal?.throwIfAborted();
        for (const item of batch) summaries.push(`Task ${summaries.length + 1}\n${item.status === "fulfilled" ? item.value : "Investigation failed."}`);
      }
      return result(summaries.join("\n\n"));
    },
  };
}
