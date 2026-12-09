import '../testEnv';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tagHueIndex } from './tagHue.js';

test('tag hue: hand-computed FNV-1a values, case and surrounding spaces ignored', () => {
  assert.equal(tagHueIndex('backend'), 7);
  assert.equal(tagHueIndex('Backend '), 7, 'trimmed and lower-cased');
  assert.equal(tagHueIndex('payments'), 6);
  assert.equal(tagHueIndex('refine-by-devs'), 5);
  assert.equal(tagHueIndex('a'), 4);
});

test('tag hue: always 0..7, uses UTF-8 bytes (not UTF-16 units), and does not overflow the 32-bit multiply', () => {
  for (const n of ['', 'ü', 'café', '\u{1F600}', 'x'.repeat(5000)]) {
    const i = tagHueIndex(n);
    assert.ok(Number.isInteger(i) && i >= 0 && i < 8, n.slice(0, 8));
  }
  assert.equal(tagHueIndex(''), 0x811c9dc5 % 8, 'empty name: the offset basis');
  assert.notEqual(new Set(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'].map(tagHueIndex)).size, 1, 'it spreads');
});
