// Opt-in live verification of public page extraction and, when configured, the worker's Brave Search key.
import assert from "node:assert/strict";
import { test } from "node:test";
import { WebService } from "../../src/web/service.js";

test("webFetch reads a real public HTTPS page through validated DNS", { timeout: 30000 }, async () => {
  const page = await new WebService().fetch("https://example.com/");
  assert.ok(page.text.length > 50); assert.equal(page.contentType, "text/html"); assert.equal(page.untrustedContent, true);
});
test("Brave returns actual search results without exposing its key", { skip: !process.env.ZUSE_BRAVE_SEARCH_API_KEY, timeout: 30000 }, async () => {
  const result = await new WebService().search("TypeScript official documentation");
  assert.ok(result.results.length > 0); assert.equal(JSON.stringify(result).includes(process.env.ZUSE_BRAVE_SEARCH_API_KEY!), false, "Provider key must not appear in results.");
});
