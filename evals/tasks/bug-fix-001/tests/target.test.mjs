import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
const { divide } = await import(pathToFileURL(join(process.env.WORKSPACE, 'calculator.mjs')).href);
test('divide returns the quotient', () => {
  assert.equal(divide(10, 2), 5);
  assert.equal(divide(9, 3), 3);
  assert.equal(divide(-10, 2), -5);
  assert.equal(divide(3, 2), 1.5);
});
