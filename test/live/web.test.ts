// Opt-in live verification of public page extraction and the configured search provider.
import assert from "node:assert/strict";
import { test } from "node:test";
import { WebService } from "../../src/web/service.js";

test("webFetch reads a real public HTTPS page through validated DNS", { timeout: 30000 }, async () => {
  const page = await new WebService().fetch("https://example.com/");
  assert.ok(page.text.length > 50); assert.equal(page.contentType, "text/html"); assert.equal(page.untrustedContent, true);
});
const web = new WebService();
test("webSearch returns actual search results without exposing its key", { skip: !web.settings.searchKey, timeout: 30000 }, async () => {
  const result = await web.search("TypeScript official documentation");
  assert.ok(result.results.length > 0); assert.equal(JSON.stringify(result).includes(web.settings.searchKey!), false, "Provider key must not appear in results.");
});
