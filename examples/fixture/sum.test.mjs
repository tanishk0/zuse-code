// Checks the fixture's addition behavior so the agent can verify its changes with a real test.
import assert from "node:assert/strict";
import { test } from "node:test";
import { sum } from "./sum.mjs";

test("sum adds positive and negative numbers", () => {
  assert.equal(sum(2, 3), 5);
  assert.equal(sum(-2, 3), 1);
});
