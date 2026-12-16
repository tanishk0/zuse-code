// Loopback only. No sockets or credentials cross the Docker boundary.
import { createServer, type ServerResponse } from "node:http";
import { createInterface } from "node:readline";
import { startProxy } from "./proxy.ts";

const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const hosts: string[] = JSON.parse((await lines.next()).value!);
const pending = new Map<number, ServerResponse>();
let next = 0;
const server = createServer((req, res) => {
  if (req.method !== "GET" && req.method !== "HEAD") return res.writeHead(405).end();
  if (!req.url?.startsWith("/") || req.url.length > 2041 || req.headers["transfer-encoding"] ||
      Number(req.headers["content-length"] ?? 0)) return res.writeHead(400).end();
  if (pending.size >= 12) return res.writeHead(429).end();
  const id = ++next;
  pending.set(id, res);
  res.setTimeout(125000, () => res.destroy());
  res.once("close", () => {
    if (pending.delete(id)) console.log(JSON.stringify({ id, cancel: true }));
  });
  console.log(JSON.stringify({ id, path: req.url.slice(1) }));
});
const env = await startProxy(server, hosts);
console.log(JSON.stringify({ pid: process.pid, env }));
for await (const line of lines) {
  const { id, status, type, data, done } = JSON.parse(line);
  const res = pending.get(id);
  if (!res) continue;
  if (res.headersSent && status !== res.statusCode) {
    res.destroy();
    continue;
  }
  if (!res.headersSent) res.writeHead(status, { "content-type": type || "application/octet-stream" });
  const bytes = Buffer.from(data, "base64");
  if (done) {
    pending.delete(id);
    res.end(bytes);
  } else if (res.writableLength > 2 * 1024 * 1024) {
    // A stalled consumer cannot accumulate an unbounded package in memory.
    res.destroy();
  } else res.write(bytes);
}
process.exit(0);
