import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compare, readFigures, totals } from './baseline.mjs';
import { staleReports } from './run.mjs';

const f = (questions, calls, tokens, pass = true) => ({ pass, questions, calls, tokens, ms: 1000 });

test('the figures file: one line per scenario, the last run of one counts, in name order', () => {
  const got = readFigures('{"id":"s02","pass":true,"tokens":5}\n{"id":"s01","pass":false,"tokens":1}\n\n{"id":"s01","pass":true,"tokens":2}\n');
  assert.deepEqual(Object.keys(got), ['s01', 's02']);
  assert.deepEqual(got.s01, { pass: true, tokens: 2 });
});

test('a run is measured only against the scenarios it shares with the baseline', () => {
  const text = compare({ s01: f(2, 3, 900) }, { s01: f(3, 3, 1000), s02: f(9, 9, 9000) });
  assert.match(text, /\| 1 scenarios in both \|/);
  assert.match(text, /\| questions \| 3 \| 2 \| -1 \(-33%\) \|/);
  assert.match(text, /\| tokens \| 1000 \| 900 \| -100 \(-10%\) \|/);
  assert.match(text, /- s01: -1 questions, -100 tokens/);
});

test('one more question is always named; a few tokens of difference are not', () => {
  assert.match(compare({ s01: f(1, 1, 1010) }, { s01: f(0, 1, 1000) }), /- s01: \+1 questions/);
  assert.match(compare({ s01: f(1, 1, 1010) }, { s01: f(1, 1, 1000) }), /No scenario moved/);
});

test('a failed scenario is named, a new one is listed, and no baseline is said plainly', () => {
  assert.match(compare({ s01: f(1, 1, 1, false), s03: f(1, 1, 1) }, { s01: f(1, 1, 1) }), /1 of 2 scenarios passed; failed: s01\.[\s\S]*Not in the baseline: s03/);
  assert.match(compare({ s01: f(1, 1, 1) }, undefined), /No baseline to compare with/);
  assert.equal(totals({ a: f(1, 2, 3), b: f(1, 2, 3, false) }).passed, 1);
});

test('old reports: the newest five of one scenario stay, and a longer id with the same start is not touched', () => {
  const at = (n) => `2026-10-2${n}T04-37-33-273Z.md`;
  const names = [...[1, 2, 3, 4, 5, 6, 7].map((n) => `s01-happy-local-${at(n)}`), 's01-happy-local-latest.md', `s01-happy-local-two-${at(0)}`];
  assert.deepEqual(staleReports(names, 's01-happy-local'), [`s01-happy-local-${at(1)}`, `s01-happy-local-${at(2)}`]);
});
