// Extracts bounded public page text and normalizes search results for the worker.
import { convert } from "html-to-text";
import { SafeHttp, publicUrl, type DownloadChunk } from "./http.js";
import { webSettings, type WebSettings } from "./config.js";

// Package metadata and tarballs only. No search, arbitrary query strings,
// account endpoints, audit POSTs, credentials or client-supplied headers.
function checkRegistry(url: URL) {
  if (url.hostname !== "registry.npmjs.org") return;
  if (url.search || !/^\/(?:@[a-z0-9_-][a-z0-9._-]*(?:%2f|\/))?[a-z0-9_~-][a-z0-9._~-]*(?:\/-\/[a-z0-9_~-][a-z0-9._~+-]*\.tgz)?$/i.test(url.pathname)
    || url.pathname.startsWith("/-/")) throw new Error("Only npm package metadata and tarballs are allowed.");
}

export class WebService {
  constructor(readonly settings: WebSettings = webSettings(), private http = new SafeHttp(settings.blockedHosts), private searchTransport: typeof fetch = fetch) {}
  private signal(signal?: AbortSignal) { return AbortSignal.any([AbortSignal.timeout(this.settings.timeoutMs), ...(signal ? [signal] : [])]); }
  async sandboxGet(path: string, signal?: AbortSignal, send?: DownloadChunk) {
    if (typeof path !== "string" || !/^[a-z0-9.-]+(?:[/?]|$)/i.test(path) || /[\\#\x00-\x20]/.test(path)) throw new Error("Invalid gateway path.");
    const npm = path.startsWith("registry.npmjs.org/");
    const timeout = AbortSignal.timeout(120000);
    const response = await this.http.get("https://" + path, signal ? AbortSignal.any([signal, timeout]) : timeout,
      send ? this.settings.packageBytes : this.settings.maxBytes, this.settings.sandboxHosts, send, url => {
        if (npm && url.hostname !== "registry.npmjs.org") throw new Error("Registry redirect blocked.");
        checkRegistry(url);
      });
    return { status: response.status, type: response.headers["content-type"], data: response.bytes?.toString("base64") ?? "" };
  }
  async asset(url: string, signal?: AbortSignal) {
    const response = await this.http.get(url, this.signal(signal), this.settings.maxBytes, this.settings.assetHosts);
    if (response.status !== 200 || !response.bytes) throw new Error("Asset download failed (HTTP " + response.status + ").");
    return response.bytes;
  }
  async fetch(url: string, signal?: AbortSignal) {
    const response = await this.http.get(url, this.signal(signal), this.settings.maxBytes);
    if (response.status < 200 || response.status >= 300) throw new Error(`Web page returned HTTP ${response.status}.`);
    const type = (response.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
    if (!["text/html", "application/xhtml+xml", "text/plain", "text/markdown", "application/json", "application/xml", "text/xml"].includes(type))
      throw new Error("webFetch supports text, HTML, JSON and XML pages; this content type is unsupported.");
    const extracted = ["text/html", "application/xhtml+xml"].includes(type) ? convert(response.body, { wordwrap: false,
      limits: { maxInputLength: this.settings.maxBytes, maxDepth: 30, maxChildNodes: 10000 },
      selectors: ["script", "style", "noscript", "iframe", "form", "nav", "footer", "img"].map((selector) => ({ selector, format: "skip" })),
    }) : response.body;
    const text = extracted.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
    return { url: response.url, contentType: type, text: text.slice(0, this.settings.maxChars), truncated: text.length > this.settings.maxChars, untrustedContent: true };
  }
  async search(query: string, signal?: AbortSignal) {
    const { searchKey, searchProvider } = this.settings;
    if (!searchKey) throw new Error("Web search is not configured. Set ZUSE_TAVILY_API_KEY or ZUSE_BRAVE_SEARCH_API_KEY on the worker.");
    if (!query.trim() || query.length > 600 || query.trim().split(/\s+/).length > 75) throw new Error("Search query must contain at most 600 characters and 75 words.");
    const tavily = searchProvider === "tavily";
    const url = new URL(tavily ? "https://api.tavily.com/search" : "https://api.search.brave.com/res/v1/web/search");
    const request: RequestInit = { signal: this.signal(signal), redirect: "error" };
    if (tavily) {
      request.method = "POST";
      request.headers = { Authorization: `Bearer ${searchKey}`, "Content-Type": "application/json" };
      request.body = JSON.stringify({ query, search_depth: "basic", max_results: 5 });
    } else {
      url.search = new URLSearchParams({ q: query, count: "5", text_decorations: "false" }).toString();
      request.headers = { accept: "application/json", "X-Subscription-Token": searchKey };
    }
    try {
      const response = await this.searchTransport(url, request);
      if (!response.ok) { await response.body?.cancel(); throw new Error("Search provider rejected the request."); }
      if (!response.body) throw new Error("Empty search response.");
      let bytes = 0; const chunks: Uint8Array[] = [];
      for await (const chunk of response.body) { bytes += chunk.length; if (bytes > this.settings.maxBytes) throw new Error("Search response too large."); chunks.push(chunk); }
      const data = JSON.parse(Buffer.concat(chunks).toString());
      const items = tavily ? data.results : data.web?.results;
      const results = (Array.isArray(items) ? items : []).slice(0, 5).flatMap((result) => {
        try { return [{ title: String(result.title ?? "").slice(0, 300), url: publicUrl(result.url ?? "", this.settings.blockedHosts).href,
          description: String(result.content ?? result.description ?? "").slice(0, 1000) }]; } catch { return []; }
      });
      // A provider diagnostic or unexpected snippet must not echo the worker's subscription token into Pi history.
      const redact = (value: string) => value.split(searchKey).join("[REDACTED]");
      return { query: redact(query), results: results.map((item) => ({ title: redact(item.title), url: redact(item.url), description: redact(item.description) })), untrustedContent: true };
    } catch { throw new Error(`Web search failed, timed out or was rate limited. Check the worker's ${searchProvider} configuration.`); }
  }
}
