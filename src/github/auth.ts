// Implements one-use PKCE login, encrypted refreshable GitHub tokens and revocable hashed browser sessions.
import { randomUUID, createHash } from "node:crypto";
import type { Pool } from "pg";
import { transaction } from "../db/database.js";
import { HttpError } from "../db/repository.js";
import { GitHubClient } from "./client.js";
import { decrypt, encrypt, hash, opaque } from "./crypto.js";

interface Tokens { access: string; expiresAt?: number; refresh?: string; refreshExpiresAt?: number }
function tokens(value: any): Tokens {
  if (typeof value.access_token !== "string" || !value.access_token || value.error) throw new HttpError(401, "GitHub sign-in failed; restart login.");
  const expiration = (seconds: unknown) => {
    if (seconds === undefined) return undefined;
    if (!Number.isSafeInteger(seconds) || Number(seconds) < 1 || Number(seconds) > 366 * 86400) throw new HttpError(502, "GitHub returned invalid token expiration.");
    return Date.now() + Number(seconds) * 1000;
  };
  return { access: value.access_token, expiresAt: expiration(value.expires_in),
    ...(typeof value.refresh_token === "string" ? { refresh: value.refresh_token, refreshExpiresAt: expiration(value.refresh_token_expires_in) } : {}) };
}
export function readCookie(header: string | undefined, name: string) {
  const values = (header ?? "").split(";").map((part) => part.trim()).filter((part) => part.startsWith(`${name}=`));
  return values.length === 1 ? values[0]!.slice(name.length + 1) : undefined;
}
export class GitHubAuth {
  readonly sessionCookie: string;
  readonly stateCookie: string;
  constructor(readonly pool: Pool, readonly client: GitHubClient) {
    this.sessionCookie = client.settings.secure ? "__Host-zuse_session" : "zuse_session";
    this.stateCookie = client.settings.secure ? "__Host-zuse_oauth" : "zuse_oauth";
  }
  cookie(name: string, value: string, seconds: number) {
    return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${this.client.settings.secure ? "; Secure" : ""}`;
  }
  async begin() {
    const state = opaque(), browser = opaque(), verifier = opaque();
    const connection = await this.pool.connect();
    try { await transaction(connection, async () => {
      await connection.query("SELECT pg_advisory_xact_lock(7240200)");
      await connection.query("DELETE FROM oauth_states WHERE expires_at<now()");
      if (Number((await connection.query("SELECT count(*) FROM oauth_states")).rows[0].count) >= 1000)
        throw new HttpError(429, "Too many pending login attempts; try again later.");
      await connection.query("INSERT INTO oauth_states(state_hash,browser_hash,verifier,expires_at) VALUES($1,$2,$3,now()+interval '10 minutes')",
        [hash(state), hash(browser), encrypt(this.client.settings.encryptionKey, verifier, `oauth:${hash(state)}`)]);
    }); } finally { connection.release(); }
    const url = new URL("https://github.com/login/oauth/authorize");
    url.search = new URLSearchParams({ client_id: this.client.settings.clientId, redirect_uri: this.client.settings.callback,
      state, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", scope: "offline_access" }).toString();
    return { url: url.href, cookie: this.cookie(this.stateCookie, browser, 600) };
  }
  async callback(code: string, state: string, browser: string | undefined) {
    if (!browser || !/^[A-Za-z0-9_-]{43}$/.test(state) || !/^[A-Za-z0-9_-]{43}$/.test(browser)) throw new HttpError(400, "Invalid login state; restart sign-in.");
    const attempt = (await this.pool.query(`DELETE FROM oauth_states WHERE state_hash=$1 AND browser_hash=$2 AND expires_at>now() RETURNING verifier`, [hash(state), hash(browser)])).rows[0];
    if (!attempt) throw new HttpError(400, "Login state expired or was already used; restart sign-in.");
    const verifier = decrypt<string>(this.client.settings.encryptionKey, attempt.verifier, `oauth:${hash(state)}`);
    const grant = tokens(await this.client.oauth({ code, code_verifier: verifier, redirect_uri: this.client.settings.callback }));
    const user = await this.client.rest("/user", grant.access);
    if (!Number.isSafeInteger(user.id) || user.id < 1 || typeof user.login !== "string") throw new HttpError(502, "GitHub returned an invalid identity.");
    const session = opaque(), connection = await this.pool.connect();
    try { await transaction(connection, async () => {
      const owner = (await connection.query(`INSERT INTO users(id,auth_subject) VALUES($1,$2)
        ON CONFLICT(auth_subject) DO UPDATE SET auth_subject=EXCLUDED.auth_subject RETURNING id`, [randomUUID(), `github:${user.id}`])).rows[0].id;
      await connection.query(`INSERT INTO github_accounts(owner_id,github_id,login,tokens) VALUES($1,$2,$3,$4)
        ON CONFLICT(owner_id) DO UPDATE SET login=EXCLUDED.login,tokens=EXCLUDED.tokens,updated_at=now()`,
      [owner, user.id, user.login, encrypt(this.client.settings.encryptionKey, grant, `github:${owner}`)]);
      await connection.query("DELETE FROM auth_sessions WHERE expires_at<now()");
      await connection.query("INSERT INTO auth_sessions(token_hash,owner_id,expires_at) VALUES($1,$2,now()+interval '7 days')", [hash(session), owner]);
    }); } finally { connection.release(); }
    return [this.cookie(this.sessionCookie, session, 604800), this.cookie(this.stateCookie, "", 0)];
  }
  async identity(header?: string) {
    const session = readCookie(header, this.sessionCookie);
    if (!session || !/^[A-Za-z0-9_-]{43}$/.test(session)) return undefined;
    return (await this.pool.query("SELECT owner_id FROM auth_sessions WHERE token_hash=$1 AND expires_at>now()", [hash(session)])).rows[0]?.owner_id as string | undefined;
  }
  async logout(header?: string) {
    const session = readCookie(header, this.sessionCookie);
    if (session) await this.pool.query("DELETE FROM auth_sessions WHERE token_hash=$1", [hash(session)]);
    return this.cookie(this.sessionCookie, "", 0);
  }
  async me(owner: string) {
    const row = (await this.pool.query("SELECT github_id::text,login FROM github_accounts WHERE owner_id=$1", [owner])).rows[0];
    return { id: owner, ...(row ? { github: row } : {}) };
  }
  async userToken(owner: string) {
    const connection = await this.pool.connect();
    try { return await transaction(connection, async () => {
      const account = (await connection.query("SELECT tokens FROM github_accounts WHERE owner_id=$1 FOR UPDATE", [owner])).rows[0];
      if (!account) throw new HttpError(401, "Sign in with GitHub to connect a repository.");
      let grant = decrypt<Tokens>(this.client.settings.encryptionKey, account.tokens, `github:${owner}`);
      if (grant.expiresAt && grant.expiresAt < Date.now() + 60000) {
        if (!grant.refresh || (grant.refreshExpiresAt && grant.refreshExpiresAt < Date.now())) throw new HttpError(401, "GitHub authorization expired; sign in again.");
        grant = tokens(await this.client.oauth({ grant_type: "refresh_token", refresh_token: grant.refresh }));
        await connection.query("UPDATE github_accounts SET tokens=$2,updated_at=now() WHERE owner_id=$1", [owner, encrypt(this.client.settings.encryptionKey, grant, `github:${owner}`)]);
      }
      return grant.access;
    }); } finally { connection.release(); }
  }
}
