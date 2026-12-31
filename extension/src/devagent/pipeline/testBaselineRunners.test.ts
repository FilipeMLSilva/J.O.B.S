import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claimedFailures, failingTestIds } from './testBaseline.js';

test('runners that print no FAIL line name their failing tests too, without line numbers, and their totals are read', () => {
  const cases: [string, string, string[], number | undefined][] = [
    ['node:test', '✔ adds (0.5ms)\n✖ the legacy report adds up (2.12ms)\nℹ pass 2\nℹ fail 1\n\n✖ failing tests:\n\ntest at test\\legacy.test.js:5:1\n✖ the legacy report adds up (2.12ms)', ['the legacy report adds up'], 1],
    ['TAP', 'ok 1 - a\nnot ok 2 - b fails\n# fail 1', ['b fails'], 1],
    ['Mocha', '  Cart\n    ✓ adds\n    1) removes the last item\n\n  1 passing (5ms)\n  1 failing', ['removes the last item'], 1],
    ['Playwright', '  1) [chromium] › e2e/a.spec.ts:12:5 › logs in ─────────\n\n  1 failed', ['[chromium] › e2e/a.spec.ts › logs in'], 1],
    ['PHPUnit', '1) App\\CartTest::testRemoves\nFailed asserting that 2 matches 3.', ['App\\CartTest::testRemoves'], undefined],
    ['Cargo', 'test a::ok ... ok\ntest a::adds ... FAILED\n\ntest result: FAILED. 1 passed; 1 failed; 0 ignored', ['a::adds'], 1],
    ['Gradle', 'com.acme.CartTest > removes the item FAILED\n\n3 tests completed, 1 failed', ['com.acme.CartTest > removes the item'], 1],
    ['.NET', '  Failed Acme.CartTests.Removes [12 ms]\nFailed!  - Failed:     1, Passed:     2', ['Acme.CartTests.Removes'], 1],
    ['Xcode', "Test Case '-[CartTests testRemoves]' failed (0.012 seconds).", ['-[CartTests testRemoves]'], undefined],
    ['RSpec', 'rspec ./spec/cart_spec.rb:12 # Cart removes\n5 examples, 1 failure', ['./spec/cart_spec.rb # Cart removes'], 1],
  ];
  for (const [name, out, ids, claimed] of cases) assert.deepEqual([failingTestIds(out), claimedFailures(out)], [ids, claimed], name);
});
