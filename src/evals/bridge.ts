// Only structured tool requests cross this pipe. No local filesystem/shell implementation is enabled.
import { createInterface } from "node:readline";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { lazyStream, type StreamFunction } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import { SessionManager, createReadToolDefinition, createWriteToolDefinition, createEditToolDefinition,
  createGrepToolDefinition, createFindToolDefinition, createLsToolDefinition,
  type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createMinimalAgent, AGENT_PROMPT_VERSION } from "../agent.js";
import { shellTools } from "../sandbox/shell.js";
import { loadConfig } from "../config.js";
import { RequestLimiter } from "./rate-limit.js";
import { modelRequest } from "../quotas/request.js";

const send = (value: unknown) => process.stdout.write(JSON.stringify(value) + "\n");
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
const iterator = lines[Symbol.asyncIterator]();
const first = await iterator.next();
if (first.done) throw new Error("Missing Harbor initialization.");
const init = JSON.parse(first.value) as { instruction: string; cwd: string; logs: string; limiter: string; rpm: number; trace?: boolean };
const config = loadConfig();
const logs = resolve(init.logs);
await mkdir(logs, { recursive: true });
const scrub = (value: unknown) => JSON.parse(JSON.stringify(value, (_key, item: unknown) =>
  typeof item === "string" ? item.split(config.apiKey).join("[REDACTED]") : item));
const limiter = new RequestLimiter(init.limiter, init.rpm);
const controller = new AbortController();
process.on("SIGTERM", () => controller.abort());
process.on("SIGINT", () => controller.abort());
const pending = new Map<string, { resolve: (value: any) => void; reject: (error: Error) => void }>();
void (async () => {
  for await (const line of { [Symbol.asyncIterator]: () => iterator }) {
    const response = JSON.parse(line);
    if (response.type === "cancel") { controller.abort(); continue; }
    const call = pending.get(response.id);
    if (!call) continue;
    pending.delete(response.id);
    response.error ? call.reject(new Error(response.error)) : call.resolve(response.result);
  }
  controller.abort();
  for (const call of pending.values()) call.reject(new Error("Harbor controller disconnected."));
})();

const factories = [createReadToolDefinition, createWriteToolDefinition, createEditToolDefinition,
  createGrepToolDefinition, createFindToolDefinition, createLsToolDefinition];
const definitions = [...factories.map(factory => factory(init.cwd)), ...shellTools];
const tools: ToolDefinition[] = definitions.map((definition) => {
  return { name: definition.name, label: definition.label, parameters: definition.parameters,
    prepareArguments: "prepareArguments" in definition ? definition.prepareArguments : undefined,
    description: definition.description.replace("/workspace", () => init.cwd),
    promptSnippet: "promptSnippet" in definition ? definition.promptSnippet : undefined,
    promptGuidelines: "promptGuidelines" in definition ? definition.promptGuidelines : undefined,
    executionMode: "sequential", execute: (id, args, signal) => new Promise((accept, reject) => {
      const abort = () => { pending.delete(id); send({ type: "cancel_tool", id }); reject(new Error("Tool cancelled.")); };
      if (signal?.aborted) return reject(new Error("Tool cancelled."));
      signal?.addEventListener("abort", abort, { once: true });
      pending.set(id, { resolve: (value) => { signal?.removeEventListener("abort", abort); accept(value); },
        reject: (error) => { signal?.removeEventListener("abort", abort); reject(error); } });
      send({ type: "tool", id, name: definition.name, args });
    }) };
});
let calls = 0, waitMs = 0;
let httpRetries = 0, rateLimitResponses = 0;
let usageComplete = true;
let input = 0, output = 0, cache = 0;
let failureClass: string | undefined;
const stream: StreamFunction = (model, context, options) => lazyStream(model, async () => {
  if (init.trace) send({ type: "generation.started" });
  const transport = modelRequest(120_000, options?.signal);
  let attempts = 0, throttledAt: number | undefined;
  const upstream = openAICompletionsApi().streamSimple(model, context, { ...options,
    // Pi retries only requests rejected before streaming. Agent turns and tools are not replayed.
    apiKey: config.apiKey, maxTokens: config.maxTokens, maxRetries: 2, timeoutMs: 150_000,
    signal: transport.signal,
    fetch: async (...args) => {
      // Retries pass through the same persisted limiter and provider cooldown.
      const admissionWait = await limiter.acquire(transport.signal);
      waitMs += throttledAt === undefined ? admissionWait : Date.now() - throttledAt;
      throttledAt = undefined;
      if (attempts++) httpRetries++;
      calls++;
      try {
        const response = await transport.fetch(...args);
        if (response.ok) failureClass = undefined;
        else {
          failureClass = [400, 401, 403, 404, 422].includes(response.status) ? "configuration" : "infrastructure";
          if (response.status === 429) {
            rateLimitResponses++;
            throttledAt = Date.now();
            await limiter.defer(response.headers.get("retry-after"));
            send({ type: "provider_status", message: `Provider returned HTTP 429 (attempt ${attempts}/3). ` +
              (attempts < 3 ? "Waiting for the shared cooldown before retrying this request." : "Retry limit reached; no valid task score.") });
          }
        }
        return response;
      } catch (error) { failureClass = "infrastructure"; throw error; }
    },
  });
  return (async function* () {
    try {
      for await (const event of upstream) {
        if (event.type === "done" || event.type === "error") {
          if (event.type === "error" && transport.timeout) failureClass = "infrastructure";
          const message = event.type === "done" ? event.message : event.error;
          const known = message.usage.totalTokens > 0;
          if (init.trace) {
            const { input, output, cacheRead, cacheWrite } = message.usage;
            send({ type: "generation.ended", error: event.type === "error",
              usage: known ? { input, output, cacheRead, cacheWrite } : undefined });
          }
          usageComplete &&= known;
          if (known) { input += message.usage.input + message.usage.cacheRead + message.usage.cacheWrite;
            output += message.usage.output; cache += message.usage.cacheRead; }
        }
        yield event;
      }
    } finally { transport.dispose(); }
  })();
}, undefined, options?.signal);

const manager = SessionManager.inMemory(logs);
const agent = await createMinimalAgent(config, logs, { tools, toolWorkspace: init.cwd,
  environmentDescription: `File and shell tools execute in Harbor's Linux task environment at ${init.cwd}. Use sandbox paths, not controller paths. The task's network policy applies. ` },
  { manager, onHistory: async () => { await writeFile(resolve(logs, "native.jsonl"),
    [manager.getHeader(), ...manager.getEntries()].map((entry) => JSON.stringify(scrub(entry))).join("\n") + "\n"); } }, stream);
try {
  const status = await agent.prompt(init.instruction, (event) => send({ type: "event", event }), controller.signal);
  const result = { status, failureClass, llmCalls: calls, rateLimitWaitMs: waitMs, usageComplete: usageComplete && calls > 0,
    httpRetries, rateLimitResponses,
    inputTokens: usageComplete && calls > 0 ? input : null, outputTokens: usageComplete && calls > 0 ? output : null,
    cacheTokens: usageComplete && calls > 0 ? cache : null, promptVersion: AGENT_PROMPT_VERSION };
  await writeFile(resolve(logs, "zuse.json"), JSON.stringify(result, null, 2));
  send({ type: "finished", result });
} finally { agent.dispose(); lines.close(); process.stdin.destroy(); }
