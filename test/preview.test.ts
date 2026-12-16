import assert from "node:assert/strict";
import { test } from "node:test";
import { previewScript } from "../src/sandbox/browser.js";

test("preview provisioning only applies to plain root npm launch commands on local HTTP", () => {
  const url = "http://localhost:3000/";
  assert.equal(previewScript({ url, command: "npm run dev -- --port 3000" }), "dev");
  assert.equal(previewScript({ url, command: "cd /workspace && npm run dev -- --port 3000" }), "dev");
  assert.equal(previewScript({ url, command: "cd /workspace/app && npm run dev" }), undefined);
  assert.equal(previewScript({ url, command: "npm start" }), "start");
  assert.equal(previewScript({ url: "http://[::1]:5173/", command: "npm run preview -- --host 127.0.0.1" }), "preview");
  for (const command of [undefined, "python3 -m http.server", "npm run build", "cd app && npm run dev",
    "npm run dev -- --port 3000 && exit", "npm run dev\n-- echo", "npm run dev -- $(echo 'hi')"]) {
    assert.equal(previewScript({ url, command }), undefined);
  }
  for (const target of ["https://localhost/", "http://example.com", "http://someone@localhost", "invalid"]) {
    assert.equal(previewScript({ url: target, command: "npm start" }), undefined);
  }
});
