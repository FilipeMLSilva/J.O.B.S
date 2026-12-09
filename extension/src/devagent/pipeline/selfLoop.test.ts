// The loop's decision, one test per outcome (pure; the session tests cover how each stop reaches Needs you).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideLoop, entryCap, isCreditStop, lateFindings, newLoop, removedByFix, SELF_REVIEW_MAX_ROUNDS } from './selfLoop.js';
import type { SelfReviewFinding } from './selfReview.js';

const f = (problem: string, over: Partial<SelfReviewFinding> = {}): SelfReviewFinding => ({ severity: 'blocking', file: 'src/a.ts', line: 3, problem, fix: '', ...over });
const base = { cap: SELF_REVIEW_MAX_ROUNDS, removed: [] as string[] };

test('M3: the backstop default is 3', { timeout: 10_000 }, () => assert.equal(SELF_REVIEW_MAX_ROUNDS, 3));

test('M3: no blocking finding is a pass, minor findings never stop the loop', { timeout: 10_000 }, () => {
  assert.deepEqual(decideLoop({ ...base, round: 1, blocking: [], state: newLoop() }), { action: 'pass' });
  assert.deepEqual(decideLoop({ ...base, round: 4, blocking: [], state: { history: [[f('x one')], [f('y two', { line: 9 })]] } }), { action: 'pass' }, 'minor-only (no blocking) goes on at any round');
});

test('M3 (a): the same blocking finding back after a fix round is no progress, even from two rounds ago', { timeout: 10_000 }, () => {
  const d = decideLoop({ ...base, round: 2, blocking: [f('the empty list throws')], state: { history: [[f('the empty list throws')]] } });
  assert.equal(d.action, 'stop');
  assert.ok(d.action === 'stop' && d.kind === 'no-progress');
  const older = decideLoop({ ...base, round: 3, blocking: [f('the empty list throws')], state: { history: [[f('the empty list throws')], [f('another thing entirely', { file: 'src/z.ts', line: 90 })]] } });
  assert.ok(older.action === 'stop' && older.kind === 'no-progress', 'a fix that flips between two states is caught');
  assert.equal(decideLoop({ ...base, round: 2, blocking: [f('a different problem', { line: 77 })], state: { history: [[f('the empty list throws')]] } }).action, 'fix', 'a new finding is progress');
});

test('M3 (a, 13.4): a finding that asks for the code the previous fix removed undoes it', { timeout: 10_000 }, () => {
  const before = ['--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1,2 +1,3 @@', '+  if (items.length === 0) return 0;', ' keep'].join('\n');
  const after = ['--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1,2 +1,2 @@', ' keep'].join('\n');
  assert.deepEqual(removedByFix(before, after), ['if (items.length === 0) return 0;'], 'hand-worked: one line was taken out');
  assert.deepEqual(removedByFix(after, before), [], 'a line the fix ADDED was not removed');
  const d = decideLoop({ ...base, round: 2, blocking: [f('the guard is missing', { fix: 'add `if (items.length === 0) return 0;` back' })], state: { history: [[f('something else', { line: 50 })]] }, removed: removedByFix(before, after) });
  assert.ok(d.action === 'stop' && d.kind === 'undo');
});

test('M3 (b): the backstop cap stops with blocking findings still open', { timeout: 10_000 }, () => {
  const state = { history: [[f('one', { line: 1 })], [f('two', { line: 20 })]] };
  assert.equal(decideLoop({ cap: 3, round: 2, blocking: [f('three', { line: 40 })], state, removed: [] }).action, 'fix', 'below the cap');
  const d = decideLoop({ cap: 3, round: 3, blocking: [f('three', { line: 40 })], state, removed: [] });
  assert.ok(d.action === 'stop' && d.kind === 'cap' && /backstop of 3/.test(d.reason));
});

test('M3 (c): the credit cap is recognised from the routed model\'s typed refusal (the error code), not from its words (B5b M4.2)', { timeout: 10_000 }, () => {
  assert.ok(isCreditStop({ code: 'credit-cap' }));
  assert.ok(!isCreditStop({}), 'a failure with no code is not a credit stop, whatever its message says');
});

test('Every entry into Self-Review shares one run budget (twice the per-entry rounds); an entry always gets at least one round', () => {
  assert.equal(entryCap(3, 0), 3);
  assert.equal(entryCap(3, 3), 3);
  assert.equal(entryCap(3, 4), 2);
  assert.equal(entryCap(3, 5), 1);
  assert.equal(entryCap(3, 12), 1, 'a change is never left unread');
});

test('Review A-06: a late blocking finding about unchanged code is demoted, except a secret, an auth hole or data loss, which still blocks', () => {
  const d1 = 'diff --git a/src/a.ts b/src/a.ts\n+one\ndiff --git a/src/b.ts b/src/b.ts\n+two';
  const d2 = 'diff --git a/src/a.ts b/src/a.ts\n+one\ndiff --git a/src/b.ts b/src/b.ts\n+two changed';
  const style = f('The helper name is unclear', { file: 'src/a.ts' });
  const secret = f('A password is hard-coded in the client', { file: 'src/a.ts', line: 9 });
  const auth = f('The route skips the authorization check', { file: 'src/a.ts', line: 12 });
  const loss = f('The handler can cause data loss when the list is empty', { file: 'src/a.ts', line: 20 });
  assert.deepEqual(lateFindings([style], d1, d2), [style], 'unchanged since the first review: late, demoted');
  assert.deepEqual(lateFindings([style, secret, auth, loss], d1, d2), [style], 'secret, auth and data loss are never late: they still block');
});
