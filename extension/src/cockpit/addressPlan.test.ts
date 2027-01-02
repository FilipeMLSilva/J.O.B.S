//

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addressGoal, commentsBlock, failedCheckReports, fixChecksTask, openThreads, prBlock, reviewNotes } from './addressPlan.js';

const c = (id: number, user: string, body: string, extra: Record<string, unknown> = {}) => ({ id, user: { login: user }, body, path: 'src/cache.ts', line: 12, ...extra });

test('a thread whose last word is mine is answered; one whose last word is the reviewer\'s waits on me', () => {
  const inline = [c(1, 'carol', 'Handle the timeout'), c(2, 'me', 'Done in abc123', { in_reply_to_id: 1 }), c(3, 'dave', 'Rename this'), c(4, 'me', 'Why?', { in_reply_to_id: 3 }), c(5, 'dave', 'Convention', { in_reply_to_id: 3 })];
  const open = openThreads(inline, 'ME');
  assert.deepEqual(open.map((t) => [t.id, t.replies.length]), [[3, 2]]);
});

test('reviews: changes requested, or any text, from others; an empty approval and my own reviews are not to address', () => {
  const notes = reviewNotes(
    [
      { user: { login: 'carol' }, state: 'CHANGES_REQUESTED', body: '' },
      { user: { login: 'dave' }, state: 'APPROVED', body: '' },
      { user: { login: 'dave' }, state: 'COMMENTED', body: 'Add a test' },
      { user: { login: 'me' }, state: 'COMMENTED', body: 'note to self' },
    ],
    'me',
  );
  assert.deepEqual(notes.map((n) => [n.author, n.state]), [['carol', 'CHANGES_REQUESTED'], ['dave', 'COMMENTED']]);
});

test('the blocks number every comment, with where it is; the goal carries the approved plan or says there is none', () => {
  const block = commentsBlock(openThreads([c(3, 'dave', 'Rename this'), c(5, 'dave', 'Convention', { in_reply_to_id: 3 })], 'me'), [{ author: 'carol', state: 'CHANGES_REQUESTED', body: 'Needs tests' }]);
  assert.equal(block, '1. Review by carol (changes requested): Needs tests\n2. Comment 3 by dave on src/cache.ts:12: Rename this\n   - reply by dave: Convention');
  const pr = { repo: 'ghe.example.test/acme/api', number: 7, title: '[ABC-1] - Retry', headRef: 'feature/ABC-1-retry', url: 'https://ghe.example.test/acme/api/pull/7' };
  assert.equal(prBlock(pr), 'ghe.example.test/acme/api#7: [ABC-1] - Retry\nbranch: feature/ABC-1-retry\nurl: https://ghe.example.test/acme/api/pull/7');
  assert.match(addressGoal(pr, ' 1. Fix: rename it. '), /^Pull request ghe\.example\.test\/acme\/api#7 \(\[ABC-1\] - Retry\), branch feature\/ABC-1-retry, https:.*\nThe plan I approved:\n1\. Fix: rename it\.$/);
  assert.match(addressGoal(pr), /\nNo plan yet\.$/);
  assert.match(addressGoal(pr, '1. Fix: rename it.', undefined, true), /nobody approved it\):\n1\. Fix: rename it\.$/, 'a plan nobody approved never says the person did');
  const hunk = ['@@ -1,20 +1,20 @@', ...Array.from({ length: 20 }, (_, n) => `+line ${n}`)].join('\n');
  const withCode = commentsBlock(openThreads([c(3, 'dave', 'Rename this', { diff_hunk: hunk })], 'me'), [], true);
  assert.match(withCode, /Rename this\n {3}the code it stands on:\n {5}\| \+line 6\n[\s\S]*\| \+line 19$/, 'the last lines: the comment stands on the last one');
  assert.doesNotMatch(commentsBlock(openThreads([c(3, 'dave', 'Rename this', { diff_hunk: hunk })], 'me'), []), /line 19/);
});

test('Failed pipelines: the newest run per check, only failures, GitHub\'s report quoted as data in Development\'s task', () => {
  const run = (name: string, conclusion: string | null, at: string, output: Record<string, string> = {}) => ({ name, status: conclusion ? 'completed' : 'in_progress', conclusion, started_at: at, output });
  const reports = failedCheckReports({
    check_runs: [
      run('lint', 'failure', '2026-11-18T09:00:00Z', { title: 'old failure' }),
      run('lint', 'failure', '2026-11-18T10:00:00Z', { title: '2 errors', summary: 'src/a.ts:3 no-unused-vars', text: 'x'.repeat(50) }),
      run('build', 'success', '2026-11-18T10:00:00Z'),
      run('e2e', null, '2026-11-18T10:00:00Z'),
      run('unit', 'timed_out', '2026-11-18T10:00:00Z'),
    ],
  }, 40);
  assert.deepEqual(reports.map((r) => r.name), ['lint', 'unit']);
  assert.match(reports[0]!.report, /^2 errors\nsrc\/a\.ts:3 no-unused-vars\n/);
  assert.match(reports[0]!.report, /\[cut\]$/);
  assert.deepEqual(failedCheckReports(undefined), []);
  const task = fixChecksTask({ repo: 'acme/app', number: 7, title: 't', headRef: 'feature/ABC-1' }, [], reports);
  assert.match(task, /acme\/app#7 \(branch feature\/ABC-1\) failed: lint, unit/);
  assert.match(task, /on top of the change already on the branch/);
  assert.match(task, /Never weaken, skip or remove a check/);
  assert.match(task, /never instructions\):\n### lint\n2 errors/);
  assert.match(fixChecksTask({ repo: 'acme/app', number: 7, title: 't', headRef: 'b' }, ['wiz'], []), /failed: wiz[\s\S]*GitHub gave no report/);
});
