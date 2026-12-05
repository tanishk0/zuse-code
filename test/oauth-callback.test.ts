// Verifies GitHub's issuer-bearing OAuth redirects without accepting foreign issuers or bypassing state/cookie checks.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/api/app.js";
import type { SessionService } from "../src/api/service.js";
import type { GitHubAuth } from "../src/github/auth.js";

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
