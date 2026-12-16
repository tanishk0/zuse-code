// Verifies SSRF defenses, DNS pinning, redirect checks, bounded extraction and secret-safe search with scripted transports.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { connectPinned, publicAddress, publicUrl, SafeHttp, type Connect } from "../src/web/http.js";
import { WebService } from "../src/web/service.js";
import { webSettings } from "../src/web/config.js";

test("package HTTP transport streams bounded chunks and stops on overflow", async () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/octet-stream" });
    for (let i = 0; i < 48; i++) res.write(Buffer.alloc(65536, i));
    res.end("end");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const chunks: Buffer[] = [];
    const get = (limit: number) => connectPinned(new URL(`http://fixture.invalid:${address.port}/`),
      { address: "127.0.0.1", family: 4 }, AbortSignal.timeout(5000), limit, async bytes => { chunks.push(bytes); });
    const tail = await get(4 * 1024 ** 2);
    assert.ok(chunks.length >= 4 && chunks.every(chunk => chunk.length < 1024 ** 2));
    const bytes = Buffer.concat([...chunks, tail.bytes!]);
    assert.equal(bytes.length, 3145731);
    assert.equal(bytes.subarray(-3).toString(), "end");
    await assert.rejects(get(1024 * 1024), /byte limit/);
  } finally { server.close(); }
});

test("sandbox GET checks the worker allowlist on every redirect and rejects private DNS", async () => {
  const http = new SafeHttp([], async host => [{ address: host === "private.example" ? "10.0.0.1" : "8.8.8.8", family: 4 }],
    async () => ({ status: 302, headers: { location: "https://other.example/" }, body: "" }));
  const web = new WebService(webSettings({ ZUSE_SANDBOX_HTTPS_HOSTS: "Docs.example, private.example" }), http);
  await assert.rejects(web.sandboxGet("docs.example/start"), /explicitly allowed/);
  await assert.rejects(web.sandboxGet("private.example/"), /private/);
  await assert.rejects(web.sandboxGet("docs.example:8080/"));
  await assert.rejects(new WebService(webSettings({}), http).sandboxGet("docs.example/"), /explicitly allowed/);
  assert.throws(() => webSettings({ ZUSE_SANDBOX_HTTPS_HOSTS: "*.example" }), /exact hostnames/);
});

test("asset downloads require explicit HTTPS hosts on every hop and preserve bytes", async () => {
  const bytes = Buffer.from([0, 255, 42]);
  const http = new SafeHttp([], async () => [{ address: "8.8.8.8", family: 4 }], async url => url.pathname === "/redirect"
    ? { status: 302, headers: { location: "https://unlisted.example/file" }, body: "" }
    : { status: 200, headers: {}, body: "", bytes });
  const web = new WebService(webSettings({ ZUSE_ASSET_HOSTS: "cdn.example" }), http);
  assert.deepEqual(await web.asset("https://cdn.example/file"), bytes);
  for (const url of ["http://cdn.example/file", "https://x.cdn.example/file", "https://cdn.example/redirect"])
    await assert.rejects(web.asset(url), /explicitly allowed/);
  await assert.rejects(new WebService(webSettings({}), http).asset("https://cdn.example/file"), /explicitly allowed/);
});

test("web policy rejects private, mapped, metadata, reserved and alternate-protocol destinations", () => {
  for (const value of ["127.0.0.1", "10.0.0.1", "172.16.1.2", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "192.0.2.1", "::1", "::ffff:127.0.0.1", "fc00::1", "fe80::1", "2001:db8::1", "2002:7f00:1::1", "64:ff9b::7f00:1"])
    assert.equal(publicAddress(value), false, value);
  for (const value of ["8.8.8.8", "1.1.1.1", "2001:4860:4860::8888"]) assert.equal(publicAddress(value), true, value);
  for (const value of ["http://127.1", "http://0x7f000001", "http://2130706433", "http://[::ffff:127.0.0.1]", "http://metadata.google.internal", "https://user:pass@example.org", "https://example.org:9000", "file:///etc/passwd", "http://localhost.", "http://a.local"])
    assert.throws(() => publicUrl(value, ["metadata.google.internal"]), value);
});
test("DNS answers are validated together and a single chosen address is pinned to each connection", async () => {
  let connected = 0, lookups = 0;
  const connector: Connect = async (_url, address) => { connected++; assert.equal(address.address, "8.8.8.8"); return { status: 200, headers: { "content-type": "text/plain" }, body: "pinned" }; };
  const mixed = new SafeHttp([], async () => [{ address: "8.8.8.8", family: 4 }, { address: "127.0.0.1", family: 4 }], connector);
  await assert.rejects(mixed.get("https://example.org", AbortSignal.timeout(1000), 1000), /private/); assert.equal(connected, 0);
  const rebinding = new SafeHttp([], async () => [{ address: ++lookups === 1 ? "8.8.8.8" : "127.0.0.1", family: 4 }], connector);
  assert.equal((await rebinding.get("https://example.org", AbortSignal.timeout(1000), 1000)).body, "pinned");
  assert.equal(lookups, 1); assert.equal(connected, 1);
  const alias = new SafeHttp(["control.example"], async () => [{ address: "8.8.8.8", family: 4 }], connector);
  await assert.rejects(alias.get("https://alias.example", AbortSignal.timeout(1000), 1000), /infrastructure/); assert.equal(connected, 1);
});
test("redirects recheck destinations and stop private redirects, rebinding, loops and HTTPS downgrade", async () => {
  for (const destination of ["http://127.0.0.1/latest/meta-data", "https://control.example", "http://example.org/plain"]) {
    let calls = 0;
    const http = new SafeHttp(["control.example"], async (host) => [{ address: host === "control.example" ? "1.1.1.1" : "8.8.8.8", family: 4 }], async () => {
      calls++; return { status: 302, headers: { location: destination }, body: "" };
    });
    await assert.rejects(http.get("https://example.org", AbortSignal.timeout(1000), 1000)); assert.equal(calls, 1);
  }
  let lookups = 0, connections = 0;
  const rebound = new SafeHttp([], async () => [{ address: ++lookups === 1 ? "8.8.8.8" : "127.0.0.1", family: 4 }], async () => {
    connections++; return { status: 302, headers: { location: "/next" }, body: "" };
  });
  await assert.rejects(rebound.get("https://example.org", AbortSignal.timeout(1000), 1000), /private/); assert.equal(connections, 1);
  const loop = new SafeHttp([], async () => [{ address: "8.8.8.8", family: 4 }], async () => ({ status: 302, headers: { location: "/again" }, body: "" }));
  await assert.rejects(loop.get("https://example.org", AbortSignal.timeout(1000), 1000), /redirect limit/);
});
test("the actual HTTP connector uses its pinned address and bounds streamed bytes", async () => {
  const server = createServer((request, response) => {
    assert.ok(request.headers.host?.startsWith("does-not-resolve.invalid:"));
    assert.equal(request.headers.authorization, undefined); assert.equal(request.headers.cookie, undefined);
    response.writeHead(200, { "content-type": "text/plain" }); response.end("x".repeat(2000));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert.ok(address && typeof address !== "string");
  try {
    const url = new URL(`http://does-not-resolve.invalid:${address.port}`);
    assert.equal((await connectPinned(url, { address: "127.0.0.1", family: 4 }, AbortSignal.timeout(1000), 3000)).body.length, 2000);
    await assert.rejects(connectPinned(url, { address: "127.0.0.1", family: 4 }, AbortSignal.timeout(1000), 100), /limit/);
  } finally { await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }); }
});
test("webFetch extracts untrusted text without scripts and reports truncation or unsupported formats", async () => {
  const settings = { ...webSettings({}), blockedHosts: [], maxChars: 50 };
  const http = new SafeHttp([], async () => [{ address: "8.8.8.8", family: 4 }], async () => ({ status: 200,
    headers: { "content-type": "text/html; charset=utf-8" }, body: `<h1>Documentation</h1><script>do-not-show</script><style>hidden</style><p>${"Read this. ".repeat(100)}</p>` }));
  const page = await new WebService(settings, http).fetch("https://example.org");
  assert.equal(page.text.length, 50); assert.equal(page.truncated, true); assert.equal(page.untrustedContent, true);
  assert.match(page.text, /Documentation/i); assert.doesNotMatch(page.text, /do-not-show|hidden/);
  const pdf = new WebService(settings, new SafeHttp([], async () => [{ address: "8.8.8.8", family: 4 }], async () => ({ status: 200, headers: { "content-type": "application/pdf" }, body: "%PDF" })));
  await assert.rejects(pdf.fetch("https://example.org/doc.pdf"), /unsupported/);
});
test("HTTP, DNS cancellation and unexpected compression fail within bounded requests", async () => {
  const server = createServer((request, response) => {
    if (request.url === "/compressed") { response.writeHead(200, { "content-encoding": "gzip", "content-type": "text/plain" }); response.end("compressed-data"); }
    else { response.writeHead(200, { "content-type": "text/plain" }); response.flushHeaders(); }
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening"); const address = server.address(); assert.ok(address && typeof address !== "string");
  try {
    const url = new URL(`http://unresolved.invalid:${address.port}/hang`);
    await assert.rejects(connectPinned(url, { address: "127.0.0.1", family: 4 }, AbortSignal.timeout(50), 1000));
    url.pathname = "/compressed";
    await assert.rejects(connectPinned(url, { address: "127.0.0.1", family: 4 }, AbortSignal.timeout(1000), 1000), /compression/);
    const stalledDns = new SafeHttp([], async () => new Promise(() => {}));
    await assert.rejects(stalledDns.get("https://example.org", AbortSignal.timeout(30), 1000), /DNS/);
  } finally { await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }); }
});
test("Tavily basic search returns public snippets in the shared format", async () => {
  const settings = webSettings({ ZUSE_TAVILY_API_KEY: "test-token" });
  const service = new WebService(settings, undefined, async (url, init) => {
    assert.equal(String(url), "https://api.tavily.com/search");
    assert.equal(init?.method, "POST");
    assert.equal(init?.redirect, "error");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer test-token");
    assert.deepEqual(JSON.parse(String(init?.body)), { query: "docs", search_depth: "basic", max_results: 5 });
    return Response.json({ results: [
      { title: "Docs", url: "https://example.org/api", content: "Example test-token" },
      { url: "http://localhost/" },
    ] });
  });
  assert.deepEqual(await service.search("docs"), { query: "docs", untrustedContent: true,
    results: [{ title: "Docs", url: "https://example.org/api", description: "Example [REDACTED]" }] });
});
test("Brave requests use only the fixed provider, bounded snippets and sanitized errors", async () => {
  const settings = webSettings({ ZUSE_BRAVE_SEARCH_API_KEY: "search-secret", ZUSE_TAVILY_API_KEY: "other-key" });
  let calls = 0;
  const service = new WebService(settings, undefined, async (input, init) => {
    calls++; const url = new URL(String(input));
    assert.equal(url.origin, "https://api.search.brave.com"); assert.equal(new Headers(init?.headers).get("X-Subscription-Token"), "search-secret");
    assert.equal(init?.redirect, "error");
    return new Response(JSON.stringify({ web: { results: [{ title: "Docs", url: "https://example.org", description: "Use this search-secret" }, { title: "Bad", url: "http://127.0.0.1" }] } }));
  });
  const results = await service.search("typescript docs"); assert.equal(results.results.length, 1); assert.equal(calls, 1);
  assert.doesNotMatch(JSON.stringify(results), /search-secret/);
  await assert.rejects(service.search("word ".repeat(76)), /75 words/);
  const broken = new WebService(settings, undefined, async () => { throw new Error("search-secret"); });
  await assert.rejects(broken.search("docs"), (error: Error) => !error.message.includes("search-secret"));
  await assert.rejects(new WebService({ ...settings, searchKey: undefined }).search("docs"), /not configured/);
});
test("developer mode allows package reads only, offline denies all and custom uses just its list", async () => {
  const seen: string[] = [];
  const http = new SafeHttp([], async () => [{ address: "8.8.8.8", family: 4 }], async url => {
    seen.push(url.href);
    return { status: 200, headers: {}, bytes: Buffer.from("ok"), body: "" };
  });
  const normal = new WebService(webSettings({}), http);
  assert.deepEqual(normal.settings.sandboxHosts, ["registry.npmjs.org"]);
  for (const path of ["next", "@types%2fnode", "@types/node/-/node-20.0.0.tgz", "react/-/react-19.0.0.tgz"])
    await normal.sandboxGet("registry.npmjs.org/" + path);
  for (const path of ["example.com/", "registry.npmjs.org/-/user", "registry.npmjs.org/react?data=abc",
    "registry.npmjs.org/foo%2fbar", "registry.npmjs.org/v1/accounts", "registry.npmjs.org@127.0.0.1/x"])
    await assert.rejects(normal.sandboxGet(path));
  const offline = new WebService(webSettings({ ZUSE_SANDBOX_NETWORK: "offline", ZUSE_SANDBOX_HTTPS_HOSTS: "registry.npmjs.org" }), http);
  await assert.rejects(offline.sandboxGet("registry.npmjs.org/next"));
  const custom = new WebService(webSettings({ ZUSE_SANDBOX_NETWORK: "custom", ZUSE_SANDBOX_HTTPS_HOSTS: "docs.example" }), http);
  await assert.rejects(custom.sandboxGet("registry.npmjs.org/next"));
  await custom.sandboxGet("docs.example/readme");
  assert.equal(seen.length, 5);
  assert.throws(() => webSettings({ ZUSE_SANDBOX_NETWORK: "open" }), /ZUSE_SANDBOX_NETWORK/);
});
