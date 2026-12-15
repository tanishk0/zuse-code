// One helper per command. Keep output bounded even when nobody is polling.
import { spawn } from "node:child_process";
import { createServer, type ServerResponse } from "node:http";
import { startProxy } from "./proxy.ts";
import { createInterface } from "node:readline";
import { constants } from "node:os";
const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const { cmd, tty, gateway } = JSON.parse((await lines.next()).value!);
// Only the worker can reach the internet. Relay GET paths over the existing
// poll channel, without forwarding request headers, bodies or credentials.
const queue: { path: string; response: ServerResponse }[] = [];
let wake: (() => void) | undefined;
const server = createServer((req, response) => {
  if (req.method !== "GET" && req.method !== "HEAD") return response.writeHead(405).end();
  if (!req.url?.startsWith("/") || req.url.length > 2041) return response.writeHead(400).end();
  if (queue.length >= 8) return response.writeHead(429).end();
  queue.push({ path: req.url.slice(1), response });
  wake?.();
});
if (gateway) {
  await startProxy(server, gateway);
}
const child = spawn(tty ? "script" : "bash", tty ? ["-qefc", cmd, "/dev/null"] : ["-c", cmd],
  { env: { ...process.env, SHELL: "/bin/bash" } });
child.stdin.on("error", () => {}); // Input may race process exit.
let output = "", truncated = false;
let exit_code: number | null = null;
for (const stream of [child.stdout, child.stderr]) {
  stream.setEncoding("utf8");
  stream.on("data", chunk => {
    output += chunk;
    if (output.length > 16000) { output = output.slice(-16000); truncated = true; }
  });
}
child.once("exit", (code, signal) => {
  // Drain the final pipe bytes without waiting indefinitely on detached children.
  const finish = () => {
    exit_code = code ?? 128 + constants.signals[signal!];
    wake?.();
  };
  const timer = setTimeout(finish, 50);
  child.once("close", () => { clearTimeout(timer); finish(); });
});
console.log(process.pid);
for await (const line of lines) {
  const { chars, wait, reply, part } = JSON.parse(line);
  if (part) {
    const response = queue[0]?.response;
    if (!response || response.destroyed) { console.log(false); continue; }
    if (!response.headersSent) response.writeHead(part.status, { "content-type": part.type || "application/octet-stream" });
    const sent = await new Promise<boolean>(resolve =>
      response.write(Buffer.from(part.data, "base64"), error => resolve(!error)));
    console.log(sent);
    continue;
  }
  if (reply) {
    const pending = queue.shift();
    const bytes = Buffer.from(reply.data, "base64");
    if (pending?.response.headersSent) {
      // A failed stream must never look like a successful truncated package.
      if (reply.status !== pending.response.statusCode) pending.response.destroy();
      else pending.response.end(bytes);
    } else pending?.response.writeHead(reply.status, {
      "content-type": reply.type || "application/octet-stream", "content-length": bytes.length,
    }).end(bytes);
  }
  if (chars && exit_code === null) {
    if (!tty && chars === "\u0004") child.stdin.end();
    else child.stdin.write(chars);
  }
  if (exit_code === null && !queue.length && wait > 0) await new Promise<void>(resolve => {
    const timer = setTimeout(resolve, wait);
    wake = () => { clearTimeout(timer); resolve(); };
  });
  wake = undefined;
  console.log(JSON.stringify({ output, exit_code, truncated, path: queue[0]?.path }));
  output = "";
  truncated = false;
}
server.close();
server.closeAllConnections();
