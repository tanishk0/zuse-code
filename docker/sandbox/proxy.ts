import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { createServer } from "node:https";

// Terminate CONNECT locally so the worker still sees and checks every GET.
// The temporary key never leaves this process. Clients trust only the public cert.
export async function startProxy(server: Server, hosts: string[]) {
  const pem = execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt",
    "ec_paramgen_curve:P-256", "-nodes", "-days", "1", "-subj", "/CN=zuse",
    "-addext", "subjectAltName=" + hosts.map(h => "DNS:" + h).join(","), "-keyout", "-"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const cert = pem.slice(pem.indexOf("-----BEGIN CERTIFICATE-----"));
  const tls = createServer({ key: pem, cert }, (req, res) => {
    const host = req.headers.host?.replace(/:443$/, "").toLowerCase();
    if (!host || !hosts.includes(host) || !req.url?.startsWith("/")) return res.writeHead(403).end();
    req.url = "/" + host + req.url;
    server.emit("request", req, res);
  });
  server.on("connect", (req, socket, head) => {
    if (!hosts.some(host => req.url?.toLowerCase() === host + ":443"))
      return socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) socket.unshift(head);
    tls.emit("connection", socket);
  });
  server.maxConnections = 16;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Proxy unavailable");
  const proxy = "http://127.0.0.1:" + address.port;
  const dir = mkdtempSync("/tmp/zuse-proxy-");
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  const ca = dir + "/proxy.pem";
  writeFileSync(ca, cert);
  const env: Record<string, string> = {
    HTTPS_PROXY: proxy, https_proxy: proxy, ZUSE_HTTPS: proxy, NO_PROXY: "localhost,127.0.0.1,::1",
    SSL_CERT_FILE: ca, CURL_CA_BUNDLE: ca, REQUESTS_CA_BUNDLE: ca, PIP_CERT: ca,
    CARGO_HTTP_CAINFO: ca, CARGO_HTTP_PROXY: proxy, NODE_EXTRA_CA_CERTS: ca,
  };
  if (hosts.includes("registry.npmjs.org")) Object.assign(env, {
    NPM_CONFIG_OFFLINE: "false", NPM_CONFIG_AUDIT: "false", NPM_CONFIG_FUND: "false", NPM_CONFIG_MAXSOCKETS: "6",
  });
  if (hosts.includes("repo.maven.apache.org")) {
    const store = dir + "/trust.p12";
    execFileSync("keytool", ["-importcert", "-noprompt", "-file", ca, "-keystore", store,
      "-storepass", "changeit"], { stdio: "ignore" });
    env.MAVEN_OPTS = (process.env.MAVEN_OPTS ?? "") + ` -Dhttps.proxyHost=127.0.0.1 -Dhttps.proxyPort=${address.port} -Djavax.net.ssl.trustStore=${store} -Djavax.net.ssl.trustStorePassword=changeit`;
  }
  return env;
}
