// Runs Pi's actual tools in Harbor's existing environment; never provisions another sandbox.
import { appendFileSync, readFileSync, existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { spawn } from "node:child_process";
import { posix } from "node:path";
import { createReadToolDefinition, createWriteToolDefinition, createEditToolDefinition, createBashToolDefinition,
  createGrepToolDefinition, createFindToolDefinition, createLsToolDefinition } from "@earendil-works/pi-coding-agent";

const cwd = process.argv[2]!;
const state = process.argv[3]!;
const request = JSON.parse(Buffer.from(process.argv[4]!, "base64").toString("utf8"));
const send = (value: unknown) => process.stdout.write(JSON.stringify(value) + "\n");
await mkdir(state, { recursive: true });
// Each shell is its own process group. Groups are reaped before verification, including detached servers.
if (request.operation === "cleanup") {
  if (existsSync(posix.join(state, "groups"))) for (const line of readFileSync(posix.join(state, "groups"), "utf8").split("\n")) {
    if (/^[1-9][0-9]*$/.test(line)) try { process.kill(-Number(line), "SIGKILL"); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  send({ type: "result", result: { content: [], details: {} } });
} else {
  const bash = createBashToolDefinition(cwd, { exposeSessionEnvironment: false, operations: {
    exec: (command, directory, options) => new Promise((accept, reject) => {
      // Keep standard shell execution and streaming; record groups for controller cancellation.
      const child = spawn("/bin/bash", ["-c", command], { cwd: directory, detached: true,
        env: { ...process.env, ...options.env }, stdio: ["ignore", "pipe", "pipe"] });
      if (child.pid) appendFileSync(posix.join(state, "groups"), `${child.pid}\n`);
      let ended = false;
      const kill = () => { if (child.pid) try { process.kill(-child.pid, "SIGKILL"); } catch {} };
      const abort = () => { kill(); finish(new Error("Shell cancelled.")); };
      const timer = options.timeout ? setTimeout(() => { kill(); finish(new Error("Shell timed out.")); }, options.timeout * 1000) : undefined;
      const finish = (error?: Error, code?: number | null) => {
        if (ended) return; ended = true; clearTimeout(timer);
        options.signal?.removeEventListener("abort", abort);
        // Background services may survive tools, but cannot keep the transport open.
        child.stdout.destroy(); child.stderr.destroy(); child.unref();
        error ? reject(error) : accept({ exitCode: code ?? 1 });
      };
      let bytes = 0;
      const data = (chunk: Buffer) => { bytes += chunk.length;
        if (bytes > 2 * 1024 * 1024) { kill(); finish(new Error("Tool output exceeded 2 MiB.")); }
        else options.onData(chunk); };
      child.stdout.on("data", data); child.stderr.on("data", data);
      child.on("error", (error) => finish(error));
      child.on("exit", (code, signal) => setImmediate(() => finish(undefined, signal ? 128 : code)));
      options.signal?.addEventListener("abort", abort, { once: true });
      if (options.signal?.aborted) abort();
    }),
  } });
  const definitions = [createReadToolDefinition(cwd), createWriteToolDefinition(cwd), createEditToolDefinition(cwd),
    bash, createGrepToolDefinition(cwd), createFindToolDefinition(cwd), createLsToolDefinition(cwd)];
  try {
    const tool = definitions.find((definition) => definition.name === request.name);
    if (!tool) throw new Error("Unknown sandbox tool.");
    const result = await tool.execute(request.id, request.args, undefined, undefined, undefined as never);
    send({ type: "result", result });
  } catch (error) { send({ type: "result", result: { content: [{ type: "text", text: error instanceof Error ? error.message : "Tool failed." }], isError: true, details: {} } }); }
}
