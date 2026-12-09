// Verifies GitHub's issuer-bearing OAuth redirects without accepting foreign issuers or bypassing state/cookie checks.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/api/app.js";
import type { SessionService } from "../src/api/service.js";
import type { GitHubAuth } from "../src/github/auth.js";

test("GitHub login reuses a valid browser session and starts OAuth only for unauthenticated users", async () => {
  let starts = 0;
  const github = {
    client: { settings: { origin: "http://127.0.0.1:3001" } },
    async identity(cookie?: string) {
      return cookie === "zuse_session=valid-session" ? "test-owner" : undefined;
    },
    async begin() {
      starts++;
      return {
        url: "https://github.com/login/oauth/authorize?state=test-state",
        cookie: "zuse_oauth=test-binding; HttpOnly; SameSite=Lax; Path=/",
      };
    },
  } as unknown as GitHubAuth;
  const service = {
    repository: {},
    async close() {},
  } as unknown as SessionService;
  const app = createApp(service, new Map(), github);
  try {
    const signedIn = await app.inject({
      url: "/auth/github/login",
      headers: { host: "127.0.0.1:3001", cookie: "zuse_session=valid-session" },
    });
    assert.equal(signedIn.statusCode, 302);
    assert.equal(signedIn.headers.location, "http://127.0.0.1:3001/");
    assert.equal(signedIn.headers["set-cookie"], undefined);
    assert.equal(starts, 0);

    for (const cookie of [
      undefined,
      "zuse_session=expired-session",
      "zuse_session=invalid-session",
    ]) {
      const signedOut = await app.inject({
        url: "/auth/github/login",
        headers: { host: "127.0.0.1:3001", ...(cookie ? { cookie } : {}) },
      });
      assert.equal(signedOut.statusCode, 302);
      assert.equal(
        signedOut.headers.location,
        "https://github.com/login/oauth/authorize?state=test-state",
      );
      assert.match(
        String(signedOut.headers["set-cookie"]),
        /zuse_oauth=test-binding/,
      );
    }
    assert.equal(starts, 3);
  } finally {
    await app.close();
  }
});

test("GitHub login switches to the callback host before setting its state cookie", async () => {
  let starts = 0;
  const github = {
    client: { settings: { origin: "http://127.0.0.1:3001" } },
    async identity() {
      return undefined;
    },
    async begin() {
      starts++;
      return {
        url: "https://github.com/login/oauth/authorize?state=test-state",
        cookie: "zuse_oauth=test-binding; HttpOnly; SameSite=Lax; Path=/",
      };
    },
  } as unknown as GitHubAuth;
  const service = {
    repository: {},
    async close() {},
  } as unknown as SessionService;
  const app = createApp(service, new Map(), github);
  try {
    for (const host of ["localhost:3001", "localhost:5173", "127.0.0.1:5173"]) {
      const redirected = await app.inject({
        url: "/auth/github/login",
        headers: { host },
      });
      assert.equal(redirected.statusCode, 302);
      assert.equal(
        redirected.headers.location,
        "http://127.0.0.1:3001/auth/github/login",
      );
      assert.equal(redirected.headers["set-cookie"], undefined);
    }
    assert.equal(starts, 0);
    const login = await app.inject({
      url: "/auth/github/login",
      headers: { host: "127.0.0.1:3001" },
    });
    assert.equal(login.statusCode, 302);
    assert.match(String(login.headers["set-cookie"]), /zuse_oauth=test-binding/);
    assert.equal(starts, 1);
  } finally {
    await app.close();
  }
});

test("GitHub connection requires authentication and redirects only to the verified App installation page", async () => {
  let slug = "zuse-code";
  const github = {
    async identity() {
      return undefined;
    },
    client: {
      settings: { origin: "http://127.0.0.1:3001" },
      jwt() {
        return "test-jwt";
      },
      async rest(path: string, token: string) {
        assert.equal(path, "/app");
        assert.equal(token, "test-jwt");
        return { slug };
      },
    },
  } as unknown as GitHubAuth;
  const service = {
    repository: {},
    async close() {},
  } as unknown as SessionService;
  const app = createApp(
    service,
    new Map([["test-token", "test-owner"]]),
    github,
  );
  try {
    assert.equal(
      (await app.inject({ url: "/github/connect" })).statusCode,
      401,
    );
    const connected = await app.inject({
      url: "/github/connect",
      headers: { authorization: "Bearer test-token" },
    });
    assert.equal(connected.statusCode, 302);
    assert.equal(
      connected.headers.location,
      "https://github.com/apps/zuse-code/installations/new",
    );
    slug = "evil.invalid/path";
    assert.equal(
      (
        await app.inject({
          url: "/github/connect",
          headers: { authorization: "Bearer test-token" },
        })
      ).statusCode,
      502,
    );
  } finally {
    await app.close();
  }
});

test("GitHub callbacks accept the expected issuer and reject malformed or foreign issuers before token exchange", async () => {
  const calls: unknown[][] = [];
  const github = {
    stateCookie: "zuse_oauth",
    client: { settings: { origin: "http://127.0.0.1:3001" } },
    async callback(...args: unknown[]) {
      calls.push(args);
      return ["zuse_session=test-session; HttpOnly; SameSite=Lax; Path=/"];
    },
  } as unknown as GitHubAuth;
  const service = {
    repository: {},
    async close() {},
  } as unknown as SessionService;
  const app = createApp(service, new Map(), github);
  const parameters = new URLSearchParams({
    code: "test-code",
    state: "test-state",
    iss: "https://github.com/login/oauth",
  });
  try {
    for (const issuer of [
      "https://example.invalid/login/oauth",
      "https://github.com/login/oauth/",
      "https://github.com/login/oauth.evil",
      "",
    ]) {
      const invalid = new URLSearchParams(parameters);
      invalid.set("iss", issuer);
      assert.equal(
        (await app.inject({ url: `/auth/github/callback?${invalid}` }))
          .statusCode,
        400,
      );
    }
    assert.equal(
      (
        await app.inject({
          url: `/auth/github/callback?${parameters}&iss=https%3A%2F%2Fgithub.com%2Flogin%2Foauth`,
        })
      ).statusCode,
      400,
    );
    assert.equal(calls.length, 0);
    const valid = await app.inject({
      url: `/auth/github/callback?${parameters}`,
      headers: { cookie: "zuse_oauth=test-browser-binding" },
    });
    assert.equal(valid.statusCode, 302);
    assert.equal(valid.headers.location, "http://127.0.0.1:3001/");
    assert.deepEqual(calls, [
      ["test-code", "test-state", "test-browser-binding"],
    ]);
    parameters.delete("iss");
    assert.equal(
      (
        await app.inject({
          url: `/auth/github/callback?${parameters}`,
          headers: { cookie: "zuse_oauth=test-browser-binding" },
        })
      ).statusCode,
      302,
    );
    const unknown = new URLSearchParams(parameters);
    unknown.set("unrecognized", "value");
    assert.equal(
      (await app.inject({ url: `/auth/github/callback?${unknown}` }))
        .statusCode,
      400,
    );
    assert.equal(calls.length, 2);
  } finally {
    await app.close();
  }
});
