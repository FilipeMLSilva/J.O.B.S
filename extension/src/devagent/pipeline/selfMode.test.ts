// B5a M2: Self mode on the runner: the Review agent file's Self mode section as the instructions, the M1 input as the data, ONE widened re-call at
// most (three triggers). The model is a scripted port; nothing here calls a real model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildReviewInput, type ReviewInputRequest } from '../../review/input.js';
import { DIFF, reader } from '../../review/inputFixture.js';
import { createSelfModeReviewer, namedPaths, selfModeInstructions } from './selfMode.js';
import type { SelfReviewInput } from './selfReview.js';

const agent = readFileSync(join(__dirname, '..', '..', '..', 'agents', 'jobs-review.agent.md'), 'utf8');
const instructions = selfModeInstructions(agent)!;
const req: ReviewInputRequest = { key: 'ABC-1', title: 'Totals', diff: DIFF, files: ['src/pricing.ts'], roots: [{ reader: reader() }], criteria: ['Totals are in cents'], plan: 'PLAN' };

const answer = (findings: object[] = [], extra: object = {}): string => JSON.stringify({ verdict: findings.some((f) => (f as { severity: string }).severity === 'blocking') ? 'fix' : 'pass', summary: 's', criteria: [{ n: 1, met: true }], findings, ...extra });

async function rig(script: string[], over: Partial<SelfReviewInput> = {}) {
  const prompts: string[] = [];
  let i = 0;
  const port = createSelfModeReviewer({ ask: async (p) => (prompts.push(p), { text: script[Math.min(i++, script.length - 1)]!, model: 'scripted' }), scan: async () => false }, { instructions });
  const input: SelfReviewInput = { key: 'ABC-1', plan: 'PLAN', criteria: req.criteria, diff: DIFF, files: ['src/pricing.ts'], built: await buildReviewInput(req), rebuild: (widen) => buildReviewInput({ ...req, widen }), ...over };
  return { prompts, result: await port.review(input) };
}

test('M2: the instructions are the agent file\'s Self mode section, the data is the M1 input', { timeout: 30_000 }, async () => {
  assert.match(instructions, /missingContext/);
  assert.match(instructions, /careful pull-request reviewer/);
  assert.match(instructions, /Your job is to APPROVE a change/, 'the bar is approval, not finding something to say');
  assert.match(instructions, /When in doubt, it is minor/);
  const r = await rig([answer()]);
  assert.equal(r.prompts.length, 1, 'one call, no tool loop');
  assert.ok(r.prompts[0]!.startsWith(instructions.slice(0, 80)), 'the agent file text leads the prompt');
  assert.match(r.prompts[0]!, /CALLER_REGRESSION/, 'the caller outside the diff is in the prompt');
  assert.match(r.prompts[0]!, /NESTED_CALLEE_REGRESSION/);
  assert.ok(r.result.ok && r.result.verdict === 'pass' && !r.result.widened);
});

test('M2 trigger 1: the model reports missing context: ONE widened call', { timeout: 30_000 }, async () => {
  const r = await rig([answer([], { missingContext: ['who calls checkout'] }), answer()]);
  assert.equal(r.prompts.length, 2);
  assert.doesNotMatch(r.prompts[0]!, /Sibling modules/);
  assert.match(r.prompts[1]!, /Sibling modules/, 'the second input is wider');
  assert.ok(r.result.ok && r.result.widened === true && /missing context/.test(r.result.note ?? ''));
});

test('M2 trigger 2: a finding cites code the model was not given: ONE widened call', { timeout: 30_000 }, async () => {
  const r = await rig([answer([{ severity: 'blocking', file: 'src/unknown.ts', line: 3, problem: 'x', fix: 'y' }]), answer()]);
  assert.equal(r.prompts.length, 2);
  assert.ok(r.result.ok && r.result.widened === true && /not in what the model was given/.test(r.result.note ?? ''));
});

test('M2 trigger 3: a finding\'s file and line cannot be located: ONE widened call', { timeout: 30_000 }, async () => {
  const past = await rig([answer([{ severity: 'minor', file: 'src/pricing.ts', line: 999, problem: 'x', fix: 'y' }]), answer()]);
  assert.equal(past.prompts.length, 2, 'a line past the end of a file the model was given');
  const lost = await rig([answer([{ severity: 'blocking', file: 'src/cart.ts', line: 3, problem: 'x', fix: 'y' }]), answer()], { locate: async () => false });
  assert.equal(lost.prompts.length, 2, 'the checkout cannot locate it');
  const found = await rig([answer([{ severity: 'blocking', file: 'src/cart.ts', line: 3, problem: 'x', fix: 'y' }])], { locate: async () => true });
  assert.equal(found.prompts.length, 1, 'a located finding on given code does not widen');
});

test('M2: the re-call never fires twice, and a failed re-call leaves the first answer standing, said', { timeout: 30_000 }, async () => {
  const twice = await rig([answer([], { missingContext: ['a'] }), answer([], { missingContext: ['b'] }), answer()]);
  assert.equal(twice.prompts.length, 2, 'never a third call');
  const failed = await rig([answer([{ severity: 'blocking', file: 'src/pricing.ts', line: 5, problem: 'p', fix: 'f' }], { missingContext: ['a'] }), 'not json']);
  assert.equal(failed.prompts.length, 2);
  assert.ok(failed.result.ok && failed.result.findings.length === 1 && /first answer stands/.test(failed.result.note ?? ''));
});

test('M2: no builder, no runner path: the legacy prompt still serves a caller without one', { timeout: 30_000 }, async () => {
  const r = await rig([answer()], { built: undefined });
  assert.equal(r.prompts.length, 1);
  assert.doesNotMatch(r.prompts[0]!, /Self mode/);
});

test('Self mode judges the code and its tests, not the criteria; a file it named as missing comes whole on the widened call', { timeout: 30_000 }, async () => {
  assert.match(instructions, /Whether the acceptance criteria are met is NOT yours to judge/);
  assert.match(instructions, /review them as code too/);
  assert.doesNotMatch(instructions, /a criterion or plan item not done/);
  assert.deepEqual(namedPaths(['src/app/user-management/page.tsx (the file the plan requires changing)', 'The users API route', 'cypress/support/mocks/backend.ts users fixture']), ['src/app/user-management/page.tsx', 'cypress/support/mocks/backend.ts']);
  const named: string[][] = [];
  await rig([answer([], { missingContext: ['src/pricing.ts (current content)'] }), answer()], { rebuild: (widen, extra) => (named.push(extra ?? []), buildReviewInput({ ...req, widen })) });
  assert.deepEqual(named, [['src/pricing.ts']], 'the widened call is built with the file the model named');
});
