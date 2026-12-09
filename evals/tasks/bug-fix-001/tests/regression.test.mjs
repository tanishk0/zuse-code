import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
const { add } = await import(pathToFileURL(join(process.env.WORKSPACE, 'calculator.mjs')).href);
test('addition still works', () => {
  assert.equal(add(2, 3), 5);
  assert.equal(add(-2, 3), 1);
});
