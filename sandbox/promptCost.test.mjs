import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parts, repeated, rowsOf } from './promptCost.mjs';

const RULES = 'Keep the change small and never touch the lock files.';
const DIFF = '## The change\n' + '+ const answer = await fetch(url, options);\n'.repeat(3);

test('a line an earlier call of the run already sent counts as sent before; short lines and the first call never do', () => {
  const rows = rowsOf([`Plan it\n${RULES}\nyes`, `Check it\n${RULES}\nyes`]);
  assert.deepEqual(rows.map((r) => [r.call, r.again]), [['Plan it', 0], ['Check it', RULES.length + 1]]);
  assert.equal(repeated('short', new Set(['short'])), 0);
});

test('the parts of a prompt add up to the prompt, biggest first', () => {
  const p = parts(`${RULES}\n${DIFF}`);
  assert.deepEqual(p.map((x) => x.name), ['The change', '(start)']);
  assert.equal(p.reduce((n, x) => n + x.chars, 0), `${RULES}\n${DIFF}`.length + 1);
});
