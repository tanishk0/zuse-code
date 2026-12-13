// Runs a saved session in a child process so recovery tests can kill a real worker during a tool call.
import { SessionStore } from "./session-store.js";
import { SavedSession } from "../../src/sessions/session.js";
import type { AgentConfig } from "../../src/config.js";

async function main() {
  const [root, id, serialized] = process.argv.slice(2);
  if (!root || !id || !serialized) throw new Error("Missing crash-worker arguments.");
  const session = await SavedSession.open(JSON.parse(serialized) as AgentConfig, id, { store: await SessionStore.open(root, id) });
  await session.prompt("Run the requested command once.", (event) => {
    if (event.type === "tool.output" && event.text.includes("ready-to-crash")) process.send?.({ ready: true });
  });
  await session.close();
}
main().catch((error: unknown) => { process.send?.({ error: error instanceof Error ? error.message : "worker failed" }); process.exitCode = 1; });
