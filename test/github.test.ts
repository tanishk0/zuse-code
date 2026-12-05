// Checks encrypted GitHub credentials, canonical repository/branch validation and production auth configuration.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { encrypt, decrypt } from "../src/github/crypto.js";
import { branchName, repositoryName } from "../src/github/repositories.js";
import { apiSettings } from "../src/api/config.js";

test("GitHub credential encryption authenticates the owner and rejects tampering", () => {
  const key = randomBytes(32), secret = { access: "private-access-token", refresh: "private-refresh-token" };
  const encoded = encrypt(key, secret, "owner-a");
  assert.doesNotMatch(encoded, /private-access-token|private-refresh-token/);
  assert.deepEqual(decrypt(key, encoded, "owner-a"), secret);
  assert.throws(() => decrypt(key, encoded, "owner-b"));
  assert.throws(() => decrypt(randomBytes(32), encoded, "owner-a"));
  const parts = encoded.split("."); parts[3] = Buffer.from("corrupted").toString("base64url");
  assert.throws(() => decrypt(key, parts.join("."), "owner-a"));
});
test("GitHub source validation rejects arbitrary URLs, option injection and malformed refs", () => {
  assert.equal(repositoryName("octocat/Hello-World"), "octocat/Hello-World");
  assert.equal(branchName("feature/new-api"), "feature/new-api");
  for (const value of ["https://github.com/a/b", "file:///repo", "a/..", "-owner/repo", "a/b?x", "a/b/c"])
    assert.throws(() => repositoryName(value));
  for (const value of ["--upload-pack=bad", "../main", "refs/heads/main", "main@{1}", "a.lock/b", "a//b", "a\nb", ".hidden", "main:"])
    assert.throws(() => branchName(value));
});
test("production cannot accept development auth and GitHub mode exposes no host workspace aliases", () => {
  assert.throws(() => apiSettings({ NODE_ENV: "production", ZUSE_AUTH_MODE: "development", ZUSE_API_TOKEN: "a".repeat(48) }));
  const settings = apiSettings({ NODE_ENV: "production", ZUSE_AUTH_MODE: "github", ZUSE_API_TOKEN: "a".repeat(48), ZUSE_WORKSPACES_JSON: '{"secret":"C:/private"}' });
  assert.equal(settings.identities.size, 0); assert.equal(settings.workspaces.size, 0);
});
