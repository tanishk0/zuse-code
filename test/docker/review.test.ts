// Verifies exact binary patches and clean review reconstruction despite sandbox-controlled Git hooks, filters and HEAD.
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildReview } from "../../src/review/build.js";
import { DockerSandbox } from "../../src/sandbox/docker.js";
import { dockerCommand } from "../../src/sandbox/process.js";
import { reviewFixture } from "../support/review-fixture.js";

test("review ignores sandbox Git metadata and exports an exact binary-safe patch", { timeout: 90000 }, async () => {
  const fixture = await reviewFixture();
  try {
    const review = await buildReview(fixture.initial, fixture.latest, fixture.baseSha);
    assert.equal(review.baseSha, fixture.baseSha);
    assert.ok(review.files.some((file) => file.path === "delete.txt" && file.status === "D"));
    assert.ok(review.files.some((file) => file.path === "renamed.txt" && file.previousPath === "rename.txt" && file.status.startsWith("R")));
    assert.ok(review.files.some((file) => file.path === "binary.bin" && file.binary));
    assert.equal(review.tree.find((file) => file.path === "mode.sh")?.mode, "100755");
    assert.equal(review.tree.find((file) => file.path === "link")?.mode, "120000");
    assert.equal(review.tree.some((file) => ["ignored.txt", "hook-ran", "filter-ran"].includes(file.path)), false);
    assert.match(review.patch, /GIT binary patch/);
    const target = await DockerSandbox.create(undefined, { archive: fixture.initial });
    try {
      await dockerCommand(["exec", target.name, "git", "reset", "--hard", "HEAD"]);
      await dockerCommand(["exec", "-i", target.name, "git", "apply", "--index", "--binary", "-"], { input: review.patch });
      assert.equal((await dockerCommand(["exec", target.name, "git", "write-tree"])).trim(), review.treeSha);
      const text = await dockerCommand(["exec", target.name, "bash", "-c", "test ! -e hook-ran; test ! -e filter-ran; cat change.txt; readlink link"]);
      assert.equal(text, "changed\nchange.txt\n");
    } finally { await target.dispose(); }
  } finally { await fixture.close(); }
});
