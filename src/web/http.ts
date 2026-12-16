// Fetches only public HTTP(S) destinations, pinning validated DNS answers to the connection and rechecking every redirect.
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import ipaddr from "ipaddr.js";

export interface Address { address: string; family: number }
export interface WebResponse { status: number; headers: Record<string, string | undefined>; body: string; bytes?: Buffer }
export type ResolveHost = (host: string) => Promise<Address[]>;
export type DownloadChunk = (bytes: Buffer, status: number, type?: string) => Promise<void>;
export type Connect = (url: URL, address: Address, signal: AbortSignal, maxBytes: number, send?: DownloadChunk) => Promise<WebResponse>;
const resolveHost: ResolveHost = (host) => lookup(host, { all: true, verbatim: true });
export function publicAddress(value: string) {
  if (!ipaddr.isValid(value) || value.includes("%")) return false;
  const address = ipaddr.process(value);
  if (address.range() !== "unicast") return false;
  return address.kind() === "ipv4" || address.match(ipaddr.parse("2000::"), 3);
}
export function publicUrl(value: string, blockedHosts: readonly string[] = []) {
  if (value.length > 2048) throw new Error("Web URL exceeds 2048 characters.");
  const url = new URL(value), host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port || !host ||
      host.includes("%") || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") ||
      blockedHosts.some((blocked) => host === blocked || host.endsWith(`.${blocked}`)) || (isIP(host) && !publicAddress(host)))
    throw new Error("Web access permits only public HTTP(S) URLs on standard ports; private and infrastructure destinations are blocked.");
  url.hash = ""; return url;
}
export const connectPinned: Connect = (url, address, signal, maxBytes, send) => new Promise((accept, reject) => {
  const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
    agent: false, family: address.family, signal, maxHeaderSize: 16384,
    lookup: (_host, _options, callback) => callback(null, address.address, address.family),
    headers: { "user-agent": "zuse-code-web/1", accept: url.hostname === "registry.npmjs.org" && !url.pathname.endsWith(".tgz")
      ? "application/vnd.npm.install-v1+json, application/json;q=0.8" : "text/html,application/xhtml+xml,text/plain,application/json;q=0.8", "accept-encoding": "identity" },
  }, async (response) => {
    const headers: Record<string, string | undefined> = {};
    for (const name of ["location", "content-type", "content-encoding"]) {
      const value = response.headers[name]; headers[name] = Array.isArray(value) ? value[0] : value;
    }
    const status = response.statusCode ?? 502;
    if ([301, 302, 303, 307, 308].includes(status)) { response.destroy(); accept({ status, headers, body: "" }); return; }
    if (Number(response.headers["content-length"] ?? 0) > maxBytes || (headers["content-encoding"] && headers["content-encoding"] !== "identity")) {
      response.destroy(); reject(new Error("Web response exceeds the size limit or uses unsupported compression.")); return;
    }
    const chunks: Buffer[] = [];
    let total = 0, buffered = 0;
    try {
      for await (const chunk of response) {
        total += chunk.length;
        if (total > maxBytes) throw new Error("Web response exceeds the byte limit.");
        chunks.push(chunk);
        buffered += chunk.length;
        if (send && buffered >= 512 * 1024) {
          await send(Buffer.concat(chunks), status, headers["content-type"]);
          buffered = chunks.length = 0;
        }
      }
      const bytes = Buffer.concat(chunks);
      accept({ status, headers, body: send ? "" : bytes.toString("utf8"), bytes });
    } catch (error) { response.destroy(); reject(error); }
  });
  request.once("error", () => reject(new Error(signal.aborted ? "Web request was cancelled or timed out." : "Web connection failed.")));
  request.end();
});
async function bounded<T>(action: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort: () => void = () => {};
  try { return await Promise.race([action, new Promise<never>((_resolve, reject) => {
    abort = () => reject(new Error("Web DNS lookup cancelled or timed out.")); signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  })]); } finally { signal.removeEventListener("abort", abort); }
}
export class SafeHttp {
  constructor(readonly blockedHosts: readonly string[], private resolver: ResolveHost = resolveHost, private connect: Connect = connectPinned) {}
  async get(value: string, signal: AbortSignal, maxBytes: number, allowedHosts?: readonly string[], send?: DownloadChunk,
    check?: (url: URL) => void) {
    let url = publicUrl(value, this.blockedHosts);
    // Also reject aliases pointing to known control-plane addresses, including publicly routed infrastructure.
    const blocked = new Set<string>();
    await Promise.all(this.blockedHosts.map(async (host) => {
      if (["localhost", "metadata.google.internal", "instance-data"].includes(host)) return; // Their standard addresses are already denied by the IP policy.
      if (isIP(host)) { blocked.add(ipaddr.process(host).toString()); return; }
      try { for (const item of await bounded(this.resolver(host), signal)) blocked.add(ipaddr.process(item.address).toString()); }
      catch { if (signal.aborted) throw new Error("Web DNS lookup timed out."); /* nonresolving infrastructure names have no reachable address */ }
    }));
    for (let redirect = 0; redirect <= 3; redirect++) {
      signal.throwIfAborted();
      if (allowedHosts && (url.protocol !== "https:" || !allowedHosts.includes(url.hostname)))
        throw new Error("Asset downloads require HTTPS and an explicitly allowed host.");
      check?.(url);
      const host = url.hostname.replace(/^\[|\]$/g, ""), addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await bounded(this.resolver(host), signal);
      if (!addresses.length || addresses.some((item) => !publicAddress(item.address) || blocked.has(ipaddr.process(item.address).toString())))
        throw new Error("Web DNS resolved to a private, reserved or infrastructure address.");
      const response = await this.connect(url, addresses[0]!, signal, maxBytes, send);
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        if (!response.headers.location || redirect === 3) throw new Error("Web redirect limit exceeded or redirect location missing.");
        const next = publicUrl(new URL(response.headers.location, url).href, this.blockedHosts);
        if (url.protocol === "https:" && next.protocol === "http:") throw new Error("HTTPS redirects cannot downgrade to HTTP.");
        url = next; continue;
      }
      return { ...response, url: url.href };
    }
    throw new Error("Web redirect limit exceeded.");
  }
}
