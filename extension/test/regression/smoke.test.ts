// The regression folder is picked up by `npm test` (and so by `jobs verify`). Imports go through `../../src`.
import '../../src/testEnv';
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('the extension regression folder runs', () => {
  assert.equal(1 + 1, 2);
});
