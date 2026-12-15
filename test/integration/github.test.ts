// Exercises OAuth, refresh, repository permissions and owner isolation with scripted GitHub responses and real PostgreSQL/S3/Docker.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, verify } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DeleteBucketCommand } from "@aws-sdk/client-s3";
import { database, migrate } from "../../src/db/database.js";
import { Repository } from "../../src/db/repository.js";
import { ObjectStorage } from "../../src/storage/s3.js";
import { createApp } from "../../src/api/app.js";
import { SessionService } from "../../src/api/service.js";
import { GitHubAuth } from "../../src/github/auth.js";
import { GitHubClient } from "../../src/github/client.js";
import { GitHubRepositories } from "../../src/github/repositories.js";
import { decrypt, encrypt, hash } from "../../src/github/crypto.js";
import { DockerSandbox } from "../../src/sandbox/docker.js";
import { PostgresSessionStore } from "../../src/sessions/postgres-store.js";
import { sweepSandboxes } from "../../src/sandbox/cache.js";
import { AgentWorker } from "../../src/jobs/worker.js";
import { jobSettings } from "../../src/jobs/config.js";
import { RunQueue } from "../../src/jobs/queue.js";
import type { ImportRepository } from "../../src/github/checkout.js";

test("GitHub login, permission intersection, session isolation and revoked queued work", { timeout: 150000 }, async () => {
  const url = new URL("postgresql://zuse:zuse-local-development@127.0.0.1:54329/zuse");
  const admin = database(url.href), schema = `github_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`CREATE SCHEMA ${schema}`); url.searchParams.set("options", `-c search_path=${schema}`);
  const pool = database(url.href), repository = new Repository(pool);
  const root = await mkdtemp(join(tmpdir(), "zuse-github-test-")), workspace = join(root, "fixture");
  await mkdir(workspace); await writeFile(join(workspace, "README.md"), "independent repository contents");
  const storage = { endpoint: "http://127.0.0.1:9000", bucket: `zuse-github-${randomUUID()}`, region: "us-east-1",
    accessKeyId: "zuse-local", secretAccessKey: "zuse-local-development", forcePathStyle: true };
  const objects = new ObjectStorage(storage);
  const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const settings = { appId: "42", clientId: "test-client", clientSecret: "test-client-secret", privateKey: keys.privateKey,
    encryptionKey: randomBytes(32), origin: "https://zuse.test", callback: "https://zuse.test/auth/github/callback", secure: true };
  const requests: Array<{ path: string; token: string; body?: any }> = [];
  const challenges = new Map<string, string>();
  let refreshes = 0, revoked = false;
  const sha = "a".repeat(40);
  const shared = { id: 1000, full_name: "acme/shared", private: true, default_branch: "main", permissions: { pull: true, push: false } };
  const publicRepo = { id: 3000, full_name: "someone/public", private: false, default_branch: "main", permissions: { pull: true, push: false } };
  const respond = (data: object, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  const client = new GitHubClient(settings, async (input, init) => {
    const url = new URL(String(input)), token = new Headers(init?.headers).get("authorization") ?? "";
    assert.ok(["github.com", "api.github.com"].includes(url.hostname));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ path: url.pathname, token, body });
    if (url.pathname === "/login/oauth/access_token") {
      assert.equal(body.client_secret, settings.clientSecret);
      if (body.grant_type === "refresh_token") {
        refreshes++; assert.equal(body.refresh_token, "refresh-alpha");
        return respond({ access_token: "user-alpha-refreshed", refresh_token: "refresh-alpha-rotated", expires_in: 28800, refresh_token_expires_in: 15552000 });
      }
      const expected = challenges.get(body.code); assert.ok(expected);
      assert.equal(createHash("sha256").update(body.code_verifier).digest("base64url"), expected);
      return respond({ access_token: `user-${body.code}`, refresh_token: `refresh-${body.code}`, expires_in: 28800, refresh_token_expires_in: 15552000 });
    }
    if (url.pathname === "/user") return respond({ id: token.includes("alpha") ? 101 : 202, login: token.includes("alpha") ? "alpha" : "beta" });
    if (url.pathname === "/user/installations") return respond({ installations: [{ id: 111, app_id: 42, account: { login: "acme" }, permissions: { contents: "write" } }] });
    if (url.pathname === "/app/installations/111") return respond({ id: 111, app_id: 42, permissions: { contents: "write" }, suspended_at: null });
    if (url.pathname === "/user/installations/111/repositories") return respond({ repositories: revoked && token.includes("alpha") ? [] : [shared] });
    if (url.pathname === "/app/installations/111/access_tokens") {
      assert.deepEqual(body, { repository_ids: [1000], permissions: { contents: "read" } });
      const jwt = token.slice(7).split(".");
      assert.equal(JSON.parse(Buffer.from(jwt[1]!, "base64url").toString()).iss, "test-client");
      assert.ok(verify("RSA-SHA256", Buffer.from(`${jwt[0]}.${jwt[1]}`), keys.publicKey, Buffer.from(jwt[2]!, "base64url")));
      return respond({ token: "installation-only-secret", permissions: { contents: "read" }, expires_at: new Date(Date.now() + 3600000).toISOString() });
    }
    if (url.pathname === "/repos/acme/shared") return respond(shared);
    const issue = { number: 42, title: "Parser bug", state: "open", body: "Empty inputs fail", comments: 1 };
    if (url.pathname.startsWith("/repos/acme/shared/issues")) {
      assert.equal(token, "Bearer user-alpha-refreshed");
      if (url.pathname.endsWith("/comments")) return respond([{ user: { login: "dev" }, body: "Repro in parser.ts" }]);
      if (url.pathname.endsWith("/42")) return respond(issue);
      const pr = { ...issue, number: 43, pull_request: {} };
      if (url.pathname.endsWith("/43")) return respond(pr);
      assert.equal(url.searchParams.get("state"), "open");
      return respond([issue, pr]);
    }
    if (url.pathname === "/repos/acme/restricted") return respond({ ...shared, id: 2000, full_name: "acme/restricted" });
    if (url.pathname === "/repos/someone/public") return token ? respond({}, 404) : respond(publicRepo);
    if (/\/repos\/(acme\/shared|someone\/public)\/branches$/.test(url.pathname)) return respond([{ name: "main", commit: { sha } }]);
    if (/\/repos\/(acme\/shared|someone\/public)\/branches\/main$/.test(url.pathname)) return respond({ name: "main", commit: { sha } });
    return respond({}, 404);
  });
  const auth = new GitHubAuth(pool, client), github = new GitHubRepositories(auth, client);
  const imports: Array<{ token?: string; id: number }> = [];
  const importer: ImportRepository = async (source, token, file) => {
    imports.push({ token, id: source.repoId });
    const sandbox = await DockerSandbox.create(workspace);
    try {
      await sandbox.execute("exec_command", { cmd: `git init -q; git config user.name Zuse; git config user.email test@zuse.invalid; git add .; git commit -qm baseline; git checkout -qb ${source.taskBranch}` });
      await sandbox.checkpoint(file);
    } finally { await sandbox.dispose(); }
  };
  const model = { model: "test", baseUrl: "http://127.0.0.1:1/v1", contextWindow: 32768, maxTokens: 4096, timeoutMs: 30000 };
  const service = new SessionService(repository, objects, model, new Map(), github, importer);
  const app = createApp(service, new Map(), auth);
  const sessions: string[] = [];
  const job = { ...jobSettings({ REDIS_URL: "redis://127.0.0.1:16379" }), prefix: `github_${randomUUID().replaceAll("-", "")}`, pollMs: 100 };
  const worker = new AgentWorker(repository, objects, { ...model, apiKey: "unused-model-key" }, job, () => {}, github);
  async function login(name: string) {
    const start = await app.inject({ url: "/auth/github/login", headers: { host: new URL(settings.origin).host } }); assert.equal(start.statusCode, 302);
    const location = new URL(String(start.headers.location)), state = location.searchParams.get("state")!;
    challenges.set(name, location.searchParams.get("code_challenge")!);
    const stateCookie = String(start.headers["set-cookie"]).split(";")[0]!;
    assert.match(String(start.headers["set-cookie"]), /HttpOnly; SameSite=Lax.*Secure/);
    const before = requests.length;
    assert.equal((await app.inject({ url: `/auth/github/callback?code=${name}&state=${state}`, headers: { cookie: `${auth.stateCookie}=wrong` } })).statusCode, 400);
    assert.equal(requests.length, before);
    const wrongIssuer = await app.inject({ url: `/auth/github/callback?code=${name}&state=${state}&iss=${encodeURIComponent("https://example.invalid/login/oauth")}`, headers: { cookie: stateCookie } });
    assert.equal(wrongIssuer.statusCode, 400); assert.equal(requests.length, before);
    const complete = await app.inject({ url: `/auth/github/callback?code=${name}&state=${state}&iss=${encodeURIComponent("https://github.com/login/oauth")}`, headers: { cookie: stateCookie } });
    assert.equal(complete.statusCode, 302, complete.body);
    assert.equal((await app.inject({ url: `/auth/github/callback?code=${name}&state=${state}`, headers: { cookie: stateCookie } })).statusCode, 400);
    const cookie = (complete.headers["set-cookie"] as string[]).find((value) => value.startsWith(`${auth.sessionCookie}=`))!.split(";")[0]!;
    const me = (await app.inject({ url: "/auth/me", headers: { cookie } })).json();
    return { cookie, owner: me.id as string, headers: { cookie, origin: settings.origin } };
  }
  try {
    await migrate(pool); await objects.initialize();
    const alpha = await login("alpha"), beta = await login("beta");
    assert.notEqual(alpha.owner, beta.owner);
    const stored = (await pool.query("SELECT tokens FROM github_accounts WHERE owner_id=$1", [alpha.owner])).rows[0].tokens;
    assert.doesNotMatch(stored, /user-alpha|refresh-alpha/);
    const browserToken = alpha.cookie.split("=")[1]!;
    assert.equal((await pool.query("SELECT 1 FROM auth_sessions WHERE token_hash=$1", [hash(browserToken)])).rowCount, 1);
    const grant = decrypt<any>(settings.encryptionKey, stored, `github:${alpha.owner}`); grant.expiresAt = Date.now() - 1;
    await pool.query("UPDATE github_accounts SET tokens=$2 WHERE owner_id=$1", [alpha.owner, encrypt(settings.encryptionKey, grant, `github:${alpha.owner}`)]);
    assert.deepEqual(await Promise.all([auth.userToken(alpha.owner), auth.userToken(alpha.owner)]), ["user-alpha-refreshed", "user-alpha-refreshed"]);
    assert.equal(refreshes, 1);
    assert.equal((await app.inject({ url: "/github/installations", headers: alpha.headers })).json().installations[0].id, 111);
    assert.equal((await app.inject({ url: "/github/installations/111/repositories", headers: alpha.headers })).json().repositories[0].canPush, false);
    assert.equal((await app.inject({ url: "/github/branches?fullName=acme%2Fshared&installationId=111", headers: alpha.headers })).json().branches[0].name, "main");
    const payload = { repository: { fullName: "acme/shared", installationId: 111, branch: "main" } };
    const issues = "/github/issues?fullName=acme%2Fshared&installationId=111";
    assert.deepEqual((await app.inject({ url: issues, headers: alpha.headers })).json().issues, [{ number: 42, title: "Parser bug" }]);
    assert.equal((await app.inject({ url: issues.replace("shared", "restricted"), headers: alpha.headers })).statusCode, 403);
    assert.equal((await app.inject({ method: "POST", url: "/sessions", headers: alpha.headers,
      payload: { repository: { ...payload.repository, issueNumber: 43 } } })).statusCode, 409);
    assert.equal((await app.inject({ method: "POST", url: "/sessions", headers: { cookie: alpha.cookie, origin: "https://evil.test" }, payload })).statusCode, 403);
    assert.equal((await app.inject({ method: "POST", url: "/sessions", headers: alpha.headers, payload: { repository: { fullName: "https://evil.test/repo" } } })).statusCode, 400);
    assert.equal((await app.inject({ method: "POST", url: "/sessions", headers: alpha.headers, payload: { repository: { fullName: "acme/restricted", installationId: 111 } } })).statusCode, 403);
    assert.equal(imports.length, 0);
    for (const identity of [alpha, beta]) {
      const created = await app.inject({ method: "POST", url: "/sessions", headers: identity.headers,
        payload: identity === alpha ? { repository: { ...payload.repository, issueNumber: 42 } } : payload });
      assert.equal(created.statusCode, 201, created.body); const row = created.json(); sessions.push(row.id);
      assert.equal(row.repository.repoId, 1000); assert.equal(row.repository.taskBranch, `zuse/${row.id}`);
      assert.equal(row.repository.issueNumber, identity === alpha ? 42 : undefined);
      if (identity === alpha) assert.match(row.issueContext, /untrusted.*Empty inputs fail.*Repro in parser.ts/s);
      else assert.equal(row.issueContext, undefined);
      assert.deepEqual(await service.history(identity.owner, row.id), []);
      assert.doesNotMatch(created.body, /installation-only-secret|user-alpha|refresh-alpha/);
    }
    assert.deepEqual(imports.map((item) => item.token), ["installation-only-secret", "installation-only-secret"]);
    assert.equal((await app.inject({ url: `/sessions/${sessions[0]}`, headers: beta.headers })).statusCode, 404);
    assert.equal((await app.inject({ url: `/sessions/${sessions[0]}/history`, headers: beta.headers })).statusCode, 404);
    const loaded = await PostgresSessionStore.open(repository, objects, sessions[0]!, alpha.owner);
    try {
      const saved = await loaded.committed(), sandbox = await DockerSandbox.create(undefined, { archive: saved.archive });
      try {
        const result = await sandbox.execute("exec_command", { cmd: "git branch --show-current; git status --porcelain; cat README.md; env; cat .git/config" });
        assert.match(JSON.stringify(result), /independent repository contents/);
        assert.doesNotMatch(JSON.stringify(result), /installation-only-secret|test-client-secret|refresh-alpha/);
      } finally { await sandbox.dispose(); }
    } finally { await loaded.close(); }
    const publicSelection = await github.select(alpha.owner, { fullName: "someone/public" });
    assert.equal(publicSelection.token, undefined); assert.equal(publicSelection.source.private, false);
    // Work accepted before revocation fails in the worker before starting any tools or model request.
    const run = await service.start(alpha.owner, sessions[0]!, "Must not execute after access is revoked.");
    revoked = true;
    assert.equal((await app.inject({ method: "POST", url: `/sessions/${sessions[1]}/runs`, headers: alpha.headers, payload: { instruction: "Wrong owner" } })).statusCode, 404);
    await assert.rejects(service.start(alpha.owner, sessions[0]!, "Revoked"), /read access/);
    await worker.start();
    let terminal: any;
    for (let i = 0; i < 200; i++) { terminal = await repository.run(run, alpha.owner); if (!["queued", "running"].includes(terminal.status)) break; await new Promise((resolve) => setTimeout(resolve, 100)); }
    assert.equal(terminal.status, "failed");
    assert.match(terminal.error, /read access/);
    assert.equal((await pool.query("SELECT count(*) FROM model_requests WHERE run_id=$1", [run])).rows[0].count, "0");
    assert.equal((await app.inject({ method: "POST", url: "/auth/logout", headers: alpha.headers })).statusCode, 204);
    assert.equal((await app.inject({ url: "/sessions", headers: alpha.headers })).statusCode, 401);
    assert.equal((await app.inject({ url: "/sessions", headers: beta.headers })).statusCode, 200);
    await pool.query("UPDATE auth_sessions SET expires_at=now()-interval '1 second'");
    assert.equal((await app.inject({ url: "/auth/me", headers: beta.headers })).statusCode, 401);
  } finally {
    await app.close(); await worker.close();
    await pool.query("UPDATE sandbox_cache SET idle_since=now()-interval '8 days'");
    await sweepSandboxes(pool, job.executionHost);
    const broker = new RunQueue(repository, job); await broker.queue.obliterate({ force: true }); await broker.close();
    for (const id of sessions) await objects.removeSession(id);
    await objects.client.send(new DeleteBucketCommand({ Bucket: storage.bucket })).catch(() => {}); objects.close();
    await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); await rm(root, { recursive: true, force: true });
  }
});
