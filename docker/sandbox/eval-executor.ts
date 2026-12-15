// Harbor exec is one-shot. A task-local socket keeps Pi and its shell sessions
// alive between calls. The rollout process guard reaps them before grading.
import { fork, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer, request } from "node:http";
import { join } from "node:path";

const cwd = process.argv[2]!;
const socketPath = join(process.argv[3]!, "tools.sock");
const payload = process.argv[4];

if (payload) {
  if (!existsSync(socketPath)) {
    const server = fork(import.meta.filename, [cwd, process.argv[3]!], { detached: true, stdio: "ignore" });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.once("exit", () => reject(new Error("Harbor tool server failed to start.")));
      server.once("message", () => resolve());
    });
    server.disconnect();
    server.unref();
  }
  const call = request({ socketPath, method: "POST", agent: false }, response => {
    if (response.statusCode !== 200) process.exitCode = 1;
    response.pipe(process.stdout);
  });
  call.end(Buffer.from(payload, "base64"));
} else {
  const { ShellSessions } = await import("../../src/sandbox/shell.ts");
  const { connectHelper } = await import("../../src/sandbox/helper.ts");
  const pi = await import("@earendil-works/pi-coding-agent");
  const tools = [pi.createReadToolDefinition, pi.createWriteToolDefinition, pi.createEditToolDefinition,
    pi.createGrepToolDefinition, pi.createFindToolDefinition, pi.createLsToolDefinition].map(factory => factory(cwd));
  const shells = new ShellSessions(async (_container, command) => {
    const child = spawn(process.execPath, [join(import.meta.dirname, "shell.ts")], { cwd, detached: true });
    const helper = await connectHelper(child, command);
    return { ...helper, close() {
      helper.close();
      if (child.pid) try { process.kill(-child.pid, "SIGKILL"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    } };
  });
  const server = createServer(async (req, res) => {
    try {
      let body = "";
      req.setEncoding("utf8");
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 2 * 1024 * 1024) throw new Error("Invalid tool payload.");
      }
      const { name, id, args } = JSON.parse(body);
      const tool = tools.find(candidate => candidate.name === name);
      let result;
      if (name === "exec_command" || name === "write_stdin") {
        if ((name === "exec_command") !== ("cmd" in args)) throw new Error("Invalid shell arguments.");
        result = await shells.run(cwd, args, () => {});
      } else if (tool) result = await tool.execute(id, args, undefined, undefined, undefined as never);
      else throw new Error("Unknown sandbox tool.");
      res.end(JSON.stringify({ type: "result", result }) + "\n");
    } catch (error) {
      const text = error instanceof Error ? error.message : "Tool failed.";
      res.end(JSON.stringify({ type: "result", result: { content: [{ type: "text", text }], isError: true, details: {} } }) + "\n");
    }
  });
  server.listen(socketPath, () => process.send!("ready"));
}
