// The Docker network remains disabled. A worker-owned pipe carries bounded
// download requests and responses, independent of shell polling.
import { spawn } from "node:child_process";
import type { ShellGateway } from "./shell.js";
import { WebService } from "../web/service.js";

// Standalone Docker tests and local sessions have no Postgres run. Apply the
// same policy and enforce their download budget for the sandbox's lifetime.
export function localGateway(): ShellGateway {
  const web = new WebService();
  let requests = 0, bytes = 0;
  const charge = (n: number) => {
    bytes += n;
    if (bytes > web.settings.packageRunBytes) throw new Error("Package download budget exhausted.");
  };
  return {
    hosts: web.settings.sandboxHosts,
    async get(path, signal, send) {
      if (++requests > web.settings.packageRequests) throw new Error("Package request budget exhausted.");
      const result = await web.sandboxGet(path, signal, async (chunk, status, type) => {
        charge(chunk.length);
        await send(chunk, status, type);
      });
      charge(Buffer.byteLength(result.data, "base64"));
      return result;
    },
  };
}

export function startEgress(container: string, initial: ShellGateway) {
  const hosts = initial.hosts.join();
  const child = spawn("docker", ["exec", "-i", container, "node", "/opt/zuse-tools/egress.ts"], { windowsHide: true });
  let gateway: ShellGateway | undefined = initial;
  const active = new Map<number, AbortController>();
  let closed = false;
  function suspend() {
    gateway = undefined;
    for (const request of active.values()) request.abort();
  }
  function close() {
    if (closed) return;
    closed = true;
    suspend();
    child.stdin.end();
  }
  function write(frame: object) {
    return new Promise<void>((resolve, reject) => {
      if (closed || child.stdin.destroyed || child.stdin.writableLength > 12 * 1024 * 1024)
        return reject(new Error("Sandbox proxy unavailable."));
      child.stdin.write(JSON.stringify(frame) + "\n", error => error ? reject(error) : resolve());
    });
  }
  async function download(id: number, path: string) {
    const policy = gateway;
    const request = new AbortController();
    active.set(id, request);
    try {
      if (!policy || !policy.hosts.includes(path.split("/")[0]!)) throw new Error("Host blocked.");
      const reply = await policy.get(path, request.signal, async (bytes, status, type) => {
        request.signal.throwIfAborted();
        await write({ id, status, type, data: bytes.toString("base64") });
      });
      request.signal.throwIfAborted();
      await write({ id, ...reply, done: true });
    } catch {
      if (!closed) await write({ id, status: 403, data: "", done: true }).catch(close);
    } finally { active.delete(id); }
  }
  return new Promise<{
    id: number; env: Record<string, string>; close: () => void; suspend: () => void;
    bind: (next: ShellGateway) => boolean;
  }>((resolve, reject) => {
    let started = false, pending = "";
    const timeout = setTimeout(fail, 15000);
    function fail() {
      clearTimeout(timeout);
      close();
      child.kill();
      reject(new Error("Could not establish the restricted sandbox proxy."));
    }
    child.on("error", fail);
    child.on("close", fail);
    child.stdin.on("error", fail);
    child.stderr.resume();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      pending += chunk;
      try {
        let end: number;
        while ((end = pending.indexOf("\n")) !== -1) {
          if (end > 16384) return fail();
          const frame = JSON.parse(pending.slice(0, end));
          pending = pending.slice(end + 1);
          if (!started) {
            const { pid, env } = frame;
            if (!Number.isSafeInteger(pid) || pid <= 1 || !env || typeof env !== "object" ||
              !/^http:\/\/127\.0\.0\.1:\d+$/.test(env.HTTPS_PROXY) ||
              !/^\/tmp\/zuse-proxy-[a-zA-Z0-9]+\/proxy\.pem$/.test(env.NODE_EXTRA_CA_CERTS) ||
              Object.values(env).some(value => typeof value !== "string")) return fail();
            started = true;
            clearTimeout(timeout);
            resolve({ id: pid, env, close, suspend, bind(next) {
              if (closed || hosts !== next.hosts.join()) return false;
              gateway = next;
              return true;
            } });
            continue;
          }
          const { id, path, cancel } = frame;
          if (!Number.isSafeInteger(id) || id <= 0) return fail();
          if (cancel) { active.get(id)?.abort(); continue; }
          if (typeof path !== "string" || path.length > 2040 || active.has(id) || active.size >= 16) return fail();
          void download(id, path);
        }
        if (pending.length > 16384) fail();
      } catch { fail(); }
    });
    child.stdin.write(JSON.stringify(initial.hosts) + "\n");
  });
}
