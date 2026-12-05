// Extracts bounded page text and searches through Brave without forwarding cookies, credentials or executable web content.
import { convert } from "html-to-text";
import { SafeHttp, publicUrl } from "./http.js";
import { webSettings, type WebSettings } from "./config.js";

export class WebService {
  constructor(readonly settings: WebSettings = webSettings(), private http = new SafeHttp(settings.blockedHosts), private searchTransport: typeof fetch = fetch) {}
  private signal(signal?: AbortSignal) { return AbortSignal.any([AbortSignal.timeout(this.settings.timeoutMs), ...(signal ? [signal] : [])]); }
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
    if (!this.settings.searchKey) throw new Error("Web search is not configured. Set ZUSE_BRAVE_SEARCH_API_KEY on the worker.");
    if (!query.trim() || query.length > 600 || query.trim().split(/\s+/).length > 75) throw new Error("Search query must contain at most 600 characters and 75 words.");
    const url = new URL("https://api.search.brave.com/res/v1/web/search");
    url.search = new URLSearchParams({ q: query, count: "5", text_decorations: "false" }).toString();
    try {
      const response = await this.searchTransport(url, { signal: this.signal(signal), redirect: "error", headers: {
        accept: "application/json", "X-Subscription-Token": this.settings.searchKey,
      } });
      if (!response.ok) { await response.body?.cancel(); throw new Error("Search provider rejected the request."); }
      if (!response.body) throw new Error("Empty search response.");
      let bytes = 0; const chunks: Uint8Array[] = [];
      for await (const chunk of response.body) { bytes += chunk.length; if (bytes > this.settings.maxBytes) throw new Error("Search response too large."); chunks.push(chunk); }
      const data = JSON.parse(Buffer.concat(chunks).toString()) as { web?: { results?: Array<{ title?: string; url?: string; description?: string }> } };
      const results = (Array.isArray(data.web?.results) ? data.web!.results : []).slice(0, 5).flatMap((result) => {
        try { return [{ title: String(result.title ?? "").slice(0, 300), url: publicUrl(result.url ?? "", this.settings.blockedHosts).href,
          description: String(result.description ?? "").slice(0, 1000) }]; } catch { return []; }
      });
      // A provider diagnostic or unexpected snippet must not echo the worker's subscription token into Pi history.
      const redact = (value: string) => value.split(this.settings.searchKey!).join("[REDACTED]");
      return { query: redact(query), results: results.map((item) => ({ title: redact(item.title), url: redact(item.url), description: redact(item.description) })), untrustedContent: true };
    } catch { throw new Error("Web search failed, timed out or was rate limited. Check the worker's Brave configuration; provider credentials are not exposed."); }
  }
}
