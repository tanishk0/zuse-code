// Checks the download boundary before any network container is started.
import assert from "node:assert/strict";
import { test } from "node:test";
import { dependencyInput } from "../src/sandbox/dependency-policy.js";

test("dependency provisioning strips executable project configuration and preserves registry inputs", () => {
  const result = dependencyInput({ manifest: { name: "fixture", version: "1.0.0", scripts: { postinstall: "do-not-run-online" },
    dependencies: { "is-number": "^7.0.0", alias: "npm:is-number@7.0.0" }, devDependencies: { typescript: "~5.9.0" },
    workspaces: undefined, config: { token: "do-not-copy" }, packageManager: "npm@10" }, lockfile: { lockfileVersion: 3, packages: { "": { version: "1.0.0" },
      "node_modules/is-number": { version: "7.0.0", resolved: "https://registry.npmjs.org/is-number/-/is-number-7.0.0.tgz", integrity: "sha512-YWJj" } } } });
  assert.equal(result.manifest.scripts, undefined);
  assert.equal(result.manifest.config, undefined);
  assert.deepEqual(result.manifest.dependencies, { "is-number": "^7.0.0", alias: "npm:is-number@7.0.0" });
  assert.ok(result.lockfile);
});

test("dependency provisioning rejects URL, Git, local and private-registry fetches", () => {
  for (const version of ["https://127.0.0.1/package.tgz", "file:../secret", "git+https://github.com/a/b", "workspace:*", "github:a/b"])
    assert.throws(() => dependencyInput({ manifest: { dependencies: { fixture: version } } }), /not supported/);
  for (const resolved of ["http://registry.npmjs.org/a.tgz", "https://registry.npmjs.org:444/a.tgz", "https://user:secret@registry.npmjs.org/a.tgz", "https://127.0.0.1/a.tgz", "https://registry.npmjs.org.evil.test/a.tgz"])
    assert.throws(() => dependencyInput({ manifest: {}, lockfile: { lockfileVersion: 3, packages: { "node_modules/fixture": { version: "1.0.0", resolved, integrity: "sha512-YWJj" } } } }), /Only HTTPS/);
  assert.throws(() => dependencyInput({ manifest: { overrides: { fixture: "file:../secret" } } }), /not supported/);
  assert.throws(() => dependencyInput({ manifest: { workspaces: ["packages/*"] } }), /workspaces/);
  assert.throws(() => dependencyInput({ manifest: {}, lockfile: { lockfileVersion: 3, packages: { "node_modules/x": { link: true } } } }), /Linked/);
});
