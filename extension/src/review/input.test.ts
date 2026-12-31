// B5a M1: the ONE review input builder. Self mode and the PR engine both call it; the planted fixture proves the INPUT holds the code sites
// of a regression in a caller outside the diff and in a nested callee (the floor: it tests what the model is given, not what it concludes).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DIFF, reader, files } from './inputFixture.js';
import { buildReviewInput, embedRank, renderReviewInput } from './input.js';
import { sessionSource } from '../testFixtures/sessionSource.js';

const base = { key: 'ABC-1', title: 'Totals in cents', diff: DIFF, files: ['src/pricing.ts'], roots: [{ reader: reader() }], criteria: ['Totals are returned in cents'], plan: 'PLAN: change total to cents' };

test('M1 floor: the input holds a caller outside the diff, a nested callee and the callback', { timeout: 30_000 }, async () => {
  const input = await buildReviewInput(base);
  const text = renderReviewInput(input);
  assert.match(text, /CALLER_REGRESSION/, 'the caller outside the diff');
  assert.match(text, /NESTED_CALLEE_REGRESSION/, 'the callee of a callee');
  assert.match(text, /CALLBACK_BODY/, 'a function passed as a callback');
  assert.match(text, /TEST_TOUCHING/, 'a test touching it');
  assert.match(text, /export function total/, 'the changed file whole');
  assert.match(text, /Totals are returned in cents/);
  assert.match(text, /PLAN: change total to cents/);
  assert.match(text, /applyDiscount\(sum\) \* 100/, 'the diff');
});

test('M1: depth is limited, and widening adds one more call-graph level', { timeout: 30_000 }, async () => {
  const input = await buildReviewInput({ ...base, depth: 1 });
  const text = renderReviewInput(input);
  assert.match(text, /applyDiscount/);
  assert.doesNotMatch(text, /NESTED_CALLEE_REGRESSION/, 'level 2 is not in a depth-1 input');
  const wide = renderReviewInput(await buildReviewInput({ ...base, depth: 1, widen: true }));
  assert.match(wide, /NESTED_CALLEE_REGRESSION/);
});

test('M1: files cut by the budget are NAMED, never dropped silently', { timeout: 30_000 }, async () => {
  const input = await buildReviewInput({ ...base, files: ['src/pricing.ts', 'src/cart.ts', 'docs/notes.md'], budgetChars: 200 });
  assert.ok(input.notShown.includes('src/cart.ts') || input.notShown.includes('docs/notes.md'));
  assert.ok(input.notShown.includes('docs/notes.md'), 'docs are never whole, and are named');
  const roomy = await buildReviewInput({ ...base, files: ['src/pricing.ts', 'docs/notes.md'] });
  assert.deepEqual(roomy.notShown, ['docs/notes.md'], 'a doc is named even when the budget has room');
  assert.deepEqual(roomy.sources.map((f) => f.path), ['src/pricing.ts']);
  assert.match(renderReviewInput(input), /not shown[^\n]*docs\/notes\.md/i);
});

test('M1 gate: Self mode and the PR review engine call the SAME builder', { timeout: 30_000 }, () => {
  const src = (p: string): string => readFileSync(join(__dirname, p), 'utf8');
  assert.match(src('./integration.ts'), /buildReviewInput/, 'the PR engine');
  assert.match(sessionSource(), /buildReviewInput/, 'Self mode');
  assert.doesNotMatch(sessionSource(), /usagesIn|changedSymbols/, 'Self mode has no builder of its own');
});

test('The reference files are given whole, marked unchanged', async () => {
  const input = await buildReviewInput({ key: 'ABC-1', diff: DIFF, files: ['src/pricing.ts'], roots: [{ reader: reader() }], criteria: [], references: ['src/money.ts', 'src/pricing.ts'] });
  const ref = input.sources.filter((s) => /\(reference: unchanged/.test(s.path));
  assert.deepEqual(ref.map((s) => s.path.split(' ')[0]), ['src/money.ts'], 'a changed file is not repeated as a reference');
  assert.match(ref[0]!.content, /CALLBACK_BODY/);
});

test('An end-to-end test in code is a test; e2e docs stay docs', () => {
  assert.equal(embedRank('cypress/e2e/images.cy.ts'), 1);
  assert.equal(embedRank('apps/web/e2e/login.spec.ts'), 1);
  assert.equal(embedRank('tests/checkout.e2e.ts'), 1);
  assert.equal(embedRank('e2e/README.md'), 3);
  assert.equal(embedRank('e2e/fixtures.json'), 3);
  assert.equal(embedRank('src/app.ts'), 0);
});

test('Files the plan targets are given whole, marked unchanged', async () => {
  const input = await buildReviewInput({ key: 'ABC-1', diff: DIFF, files: ['src/pricing.ts'], roots: [{ reader: reader() }], criteria: [], planFiles: ['src/money.ts', 'src/pricing.ts', 'src/missing.ts'] });
  const target = input.sources.find((s) => s.path.startsWith('src/money.ts'));
  assert.ok(target, 'the plan target the change did not touch is shown');
  assert.match(target.path, /\(unchanged by this change: a file the plan targets, as it is now\)$/);
  assert.equal(input.sources.filter((s) => s.path.startsWith('src/pricing.ts')).length, 1, 'a changed file is not shown twice');
  assert.ok(!input.sources.some((s) => s.path.startsWith('src/missing.ts')), 'a file that does not exist is skipped');
});
