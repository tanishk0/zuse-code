// Playwright runs inside the network-disabled coding container.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

console.log(process.pid);
const browser = await chromium.launch({ executablePath: "/usr/bin/chromium-headless-shell" });
const page = await browser.newPage({ viewport: { width: 1024, height: 720 }, serviceWorkers: "block", acceptDownloads: false });
page.setDefaultTimeout(5000);
const logs: string[] = [];
function log(message: string) {
  logs.push(message.slice(0, 500));
  if (logs.length > 30) logs.shift();
}
page.on("console", message => log(`${message.type()}: ${message.text()}`));
page.on("pageerror", error => log(`error: ${error.message}`));
page.on("popup", popup => void popup.close());

function local(url: URL) {
  return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && !url.username && !url.password;
}
await page.context().route("**/*", route => local(new URL(route.request().url())) ? route.continue() : route.abort());

async function run(name: string, args: Record<string, string>) {
  switch (name) {
    case "browser_open": {
      const url = new URL(args.url!);
      if (!local(url)) throw new Error("Only sandbox localhost HTTP URLs are allowed.");
      let output = "";
      function launch(command: string) {
        const server = spawn("bash", ["-c", command], { stdio: ["ignore", "pipe", "pipe"] });
        for (const stream of [server.stdout, server.stderr]) stream.on("data", chunk => { output = (output + chunk).slice(-1500); });
        return server;
      }
      // Without a command, try the running app first. A cold compilation can
      // take much longer than binding the port. Only fall back on refusal.
      let server = args.command ? launch(args.command) : undefined;
      const deadline = Date.now() + 45000;
      for (;;) {
        try {
          const response = await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: Math.max(1, deadline - Date.now()) });
          return `HTTP ${response?.status()} ${page.url()} – ${await page.title()}`;
        } catch (error) {
          if (server?.exitCode != null || Date.now() >= deadline || !String(error).includes("ERR_CONNECTION_REFUSED"))
            throw new Error(`${error}\n${output}`);
          server ??= launch(`python3 -m http.server ${url.port || 80} --bind ${url.hostname === "[::1]" ? "::1" : "127.0.0.1"}`);
          await delay(250);
        }
      }
    }
    case "browser_snapshot":
      return `${page.url()}\n${await page.ariaSnapshot({ mode: "ai" })}`;
    case "browser_interact": {
      const target = args.ref ? page.getByRef(args.ref) : undefined;
      if (args.action === "click" && target) await target.click();
      else if (args.action === "fill" && target && args.value !== undefined) await target.fill(args.value);
      else if (args.action === "press" && args.value) await (target ?? page.keyboard).press(args.value);
      else if (args.action === "scroll") await page.mouse.wheel(0, args.value === "up" ? -600 : 600);
      else throw new Error("Check action, ref and value. Use browser_snapshot for fresh refs.");
      return `Done. ${page.url()}`;
    }
    case "browser_console": return logs.join("\n") || "No console messages.";
    case "browser_screenshot": {
      const jpeg = await page.screenshot({ type: "jpeg", quality: 65 });
      if (jpeg.length > 256 * 1024) throw new Error("Screenshot too large. Use browser_snapshot.");
      return { type: "image", mimeType: "image/jpeg", data: jpeg.toString("base64") };
    }
    default: throw new Error("Unknown browser action.");
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  try {
    const { name, args } = JSON.parse(line);
    const result = await run(name, args);
    const content = typeof result === "string" ? [{ type: "text", text: result.slice(0, 12000) }]
      : [{ type: "text", text: "Viewport screenshot (1024 × 720)." }, result];
    console.log(JSON.stringify({ content, details: {} }));
  } catch (error) {
    console.log(JSON.stringify({ error: String(error).slice(0, 2500) }));
  }
}
await browser.close();
