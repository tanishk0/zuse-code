// Makes bounded calls to fixed GitHub endpoints and signs short-lived GitHub App JWTs.
import { sign } from "node:crypto";
import { HttpError } from "../db/repository.js";
import type { GitHubSettings } from "./config.js";
export class GitHubError extends HttpError {
  constructor(readonly upstreamStatus: number) {
    super(upstreamStatus === 401 ? 401 : upstreamStatus === 404 ? 404 : upstreamStatus === 403 ? 403 : upstreamStatus === 429 ? 429 : [409, 422].includes(upstreamStatus) ? 409 : upstreamStatus === 400 ? 400 : 502,
      upstreamStatus === 401 ? "GitHub authorization expired or was revoked; sign in again." :
        upstreamStatus === 404 ? "GitHub resource not found or access was removed." :
          upstreamStatus === 403 ? "GitHub denied access; check installation permissions, organization approval and SSO." :
            [400, 409, 422].includes(upstreamStatus) ? "GitHub rejected the operation; check branch rules, repository state, permissions and existing forks or pull requests." : "GitHub is unavailable or rate limited; try again later.");
  }
}
export class GitHubClient {
  constructor(readonly settings: GitHubSettings, private transport: typeof fetch = fetch) {}
  jwt() {
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const input = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat: now - 60, exp: now + 540, iss: this.settings.clientId })}`;
    return `${input}.${sign("RSA-SHA256", Buffer.from(input), this.settings.privateKey).toString("base64url")}`;
  }
  private async json(url: string, init: RequestInit): Promise<any> {
    let response: Response;
    try { response = await this.transport(url, { ...init, redirect: "error", signal: AbortSignal.any([AbortSignal.timeout(10000), ...(init.signal ? [init.signal] : [])]) }); }
    catch { throw new HttpError(502, "GitHub connection failed; try again later."); }
    if (!response.ok) { await response.body?.cancel(); throw new GitHubError(response.status); }
    let bytes = 0; const chunks: Uint8Array[] = [];
    if (!response.body) throw new HttpError(502, "GitHub returned an empty response.");
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > 4 * 1024 * 1024) throw new HttpError(502, "GitHub response exceeded the size limit.");
      chunks.push(chunk);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString()); }
    catch { throw new HttpError(502, "GitHub returned an invalid response."); }
  }
  rest(path: string, token?: string, body?: object, signal?: AbortSignal, method?: "POST" | "PATCH") {
    if (!path.startsWith("/") || path.startsWith("//")) throw new Error("Invalid GitHub API path.");
    return this.json(`https://api.github.com${path}`, { method: method ?? (body ? "POST" : "GET"), headers: {
      accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2026-03-10", "user-agent": "zuse-code",
      ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}),
    }, ...(body ? { body: JSON.stringify(body) } : {}), signal });
  }
  oauth(body: Record<string, string>) {
    return this.json("https://github.com/login/oauth/access_token", { method: "POST", headers: {
      accept: "application/json", "content-type": "application/json", "user-agent": "zuse-code",
    }, body: JSON.stringify({ client_id: this.settings.clientId, client_secret: this.settings.clientSecret, ...body }) });
  }
}
