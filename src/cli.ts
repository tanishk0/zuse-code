import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { createMinimalAgent } from "./agent.js";
import { loadConfig } from "./config.js";
import { redact, type AgentEvent } from "./events.js";

function display(event: AgentEvent) {
  switch (event.type) {
    case "run.started": process.stdout.write("\n[working]\n"); break;
    case "assistant.delta": process.stdout.write(event.text); break;
    case "tool.started": process.stdout.write(`\n[tool ${event.name}]\n`); break;
    case "tool.output": break; // Pi partial results may be cumulative; print finalized output once.
    case "tool.completed":
      process.stdout.write(`${event.text}\n[${event.name}: ${event.isError ? "error" : "ok"}]\n`); break;
    case "run.finished":
      process.stdout.write(`\n[${event.status}]${event.error ? ` ${event.error}` : ""}\n`); break;
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    workspace: { type: "string", default: "examples/fixture" },
    prompt: { type: "string" }, help: { type: "boolean", short: "h" },
  } });
  if (values.help) {
    console.log('npm run dev -- [--workspace <trusted-directory>] [--prompt "instruction"]\nWithout --prompt, starts a chat. /exit quits; Ctrl+C stops an active run.');
    return;
  }
  const config = loadConfig();
  const agent = await createMinimalAgent(config, values.workspace);
  let controller: AbortController | undefined;
  let input: ReturnType<typeof createInterface> | undefined;
  let inputClosed = false;
  const onInterrupt = () => {
    if (controller) controller.abort();
    else input?.close();
  };
  process.on("SIGINT", onInterrupt);
  const run = async (instruction: string) => {
    controller = new AbortController();
    try { return await agent.prompt(instruction, display, controller.signal); }
    finally { controller = undefined; }
  };
  try {
    console.log(`Zuse Code — Phase 1\nModel: ${config.model}\nLocal tools enabled. Use only a trusted, disposable workspace.`);
    if (values.prompt !== undefined) {
      const status = await run(values.prompt);
      process.exitCode = status === "completed" ? 0 : status === "cancelled" ? 130 : 1;
    } else {
      if (!process.stdin.isTTY) throw new Error("Use --prompt when stdin is not an interactive terminal.");
      input = createInterface({ input: process.stdin, output: process.stdout });
      input.on("close", () => { inputClosed = true; });
      input.on("SIGINT", onInterrupt);
      while (!inputClosed) {
        let instruction: string;
        try { instruction = await input.question("\nzuse> "); }
        catch (cause) { if (inputClosed) break; throw cause; }
        if (instruction.trim() === "/exit") break;
        if (instruction.trim()) await run(instruction);
      }
    }
  } finally {
    input?.close();
    process.off("SIGINT", onInterrupt);
    agent.dispose();
  }
}

main().catch((cause: unknown) => {
  const message = cause instanceof Error ? cause.message : "Unexpected failure.";
  console.error(redact(message, process.env.ZUSE_API_KEY ?? ""));
  process.exitCode = 1;
});
